package codes.t3.android.sync

import androidx.room.withTransaction
import codes.t3.android.data.OutboxDao
import codes.t3.android.data.OutboxEntity
import codes.t3.android.data.QueuedAnswer
import codes.t3.android.data.T3Database
import codes.t3.android.data.ThreadItemEntity
import codes.t3.android.protocol.RpcFailureException
import codes.t3.android.protocol.T3Commands
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.protocol.ThreadSuggestion
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull

// Cancelling a queued run can remove its message from the visible timeline. The
// run still proves the server accepted the prompt, even if its reply was lost.
internal fun JsonObject.outboxMessageIds(): List<String> {
    val projection = this["projection"] as? JsonObject ?: return emptyList()
    return buildList {
        for (item in (projection["messages"] as? JsonArray).orEmpty()) {
            if (item is JsonObject && item["role"] == JsonPrimitive("user")) {
                (item["id"] as? JsonPrimitive)?.contentOrNull?.let(::add)
            }
        }
        for (run in (projection["runs"] as? JsonArray).orEmpty()) {
            if (run is JsonObject && run["status"] == JsonPrimitive("cancelled")) {
                (run["userMessageId"] as? JsonPrimitive)?.contentOrNull?.let(::add)
            }
        }
    }
}

// An accepted send and its timeline echo travel on independent streams. Match
// by message ID so the real turn replaces this text without an empty interval.
internal suspend fun T3Database.acceptText(item: OutboxEntity) = withTransaction {
    if (outbox().deleteSent(item.commandId) != 1) return@withTransaction
    val messages = threadItems()
    val key = "msg:${item.messageId}"
    val current = messages.getById(item.environmentId, item.threadId, key)
    if (current != null) {
        if (current.text.isEmpty()) messages.upsert(current.copy(text = item.text))
        return@withTransaction
    }
    messages.upsert(ThreadItemEntity(
        environmentId = item.environmentId,
        threadId = item.threadId,
        itemId = key,
        ordinal = messages.getMaxOrdinal(item.environmentId, item.threadId) + 1,
        type = "user_message",
        role = "user",
        title = null,
        text = item.text,
        detailJson = null,
        streaming = false,
        status = null,
        createdAt = item.createdAt,
        updatedAt = 0,
    ))
}

internal enum class QuestionState { CURRENT, CHANGED, UNKNOWN }

internal fun QueuedAnswer.checkQuestion(threadId: String, snapshot: JsonObject): QuestionState {
    if (!snapshot.isBoundedSnapshot() || snapshot.isCachedSnapshot) return QuestionState.UNKNOWN
    val sequence = (snapshot["snapshotSequence"] as JsonPrimitive).longOrNull ?: return QuestionState.UNKNOWN
    val projection = snapshot["projection"] as? JsonObject ?: return QuestionState.UNKNOWN
    if (sequence < observedSequence || ("threadId" in snapshot && snapshot["threadId"] != JsonPrimitive(threadId)) ||
        (projection["thread"] as? JsonObject)?.get("id") != JsonPrimitive(threadId)
    ) return QuestionState.UNKNOWN
    val raw = projection["runtimeRequests"] as? JsonArray ?: return QuestionState.UNKNOWN
    val requests = T3ProtocolParser.parseRuntimeRequests(projection)
    if (!requests.completeRequests(raw)) return QuestionState.UNKNOWN
    val request = requests.singleOrNull { it.requestId == requestId } ?: return QuestionState.CHANGED
    if (request.status != "pending" || request.kind != "user_input") return QuestionState.CHANGED
    val current = raw.filterIsInstance<JsonObject>().singleOrNull { it["id"] == JsonPrimitive(requestId) }
    if (current?.get("status") != JsonPrimitive("pending")) return QuestionState.UNKNOWN
    val form = T3ProtocolParser.parseQuestionsFromPayload(request.payloadJson)
    return if (form == questions && form.isNotEmpty()) QuestionState.CURRENT else QuestionState.CHANGED
}

internal suspend fun runTextOutbox(
    envId: String,
    outbox: OutboxDao,
    wake: ReceiveChannel<Unit>,
    probe: suspend () -> Unit,
    checkQuestion: suspend (OutboxEntity) -> QuestionState,
    onAccepted: suspend (OutboxEntity, Long) -> Unit,
    dispatch: suspend (JsonObject) -> JsonElement,
) {
    outbox.recoverInterrupted(envId)
    var backoffMs = 1_000L
    wake.receive()
    while (true) {
        outbox.deleteConfirmed(envId)
        val waiting = mutableSetOf<String>()
        var online: Boolean? = null
        for (item in outbox.getPendingForEnvironment(envId)) {
            if (item.threadId in waiting) continue
            // A live loopback socket can still be offline upstream. Leave the
            // row cancellable until the destination itself has answered.
            if (online == null) {
                online = try {
                    probe()
                    true
                } catch (_: Exception) {
                    currentCoroutineContext().ensureActive()
                    false
                }
            }
            if (online == false) {
                waiting.add(item.threadId)
                continue
            }
            val question = if (item.answer == null) null else try {
                checkQuestion(item)
            } catch (_: Exception) {
                currentCoroutineContext().ensureActive()
                QuestionState.UNKNOWN
            }
            if (question == QuestionState.UNKNOWN) {
                waiting.add(item.threadId)
                continue
            }
            if (outbox.claim(item.commandId, item.status) != 1) continue
            try {
                currentCoroutineContext().ensureActive()
                if (question == QuestionState.CHANGED) {
                    val notice = if (item.status == "pending") "Answer not sent. The question closed or changed."
                        else "The question closed or changed. Check the conversation for your answer."
                    outbox.finishAttempt(item.commandId, "refused", notice)
                    continue
                }
                val result = item.deliver(dispatch, onAccepted) ?: continue
                outbox.finishAttempt(item.commandId, result.status, result.error)
                if (result.status == "queued" || result.status == "pending") online = false
                if (online == false || result.status == "confirming") waiting.add(item.threadId)
            } catch (cancelled: CancellationException) {
                withContext(NonCancellable) {
                    val status = if (item.status == "queued") "queued" else "confirming"
                    outbox.finishAttempt(item.commandId, status, item.error)
                }
                throw cancelled
            }
        }
        if (waiting.isEmpty()) {
            backoffMs = 1_000L
            wake.receive()
        } else {
            withTimeoutOrNull(backoffMs) { wake.receive() }
            backoffMs = (backoffMs * 2).coerceAtMost(60_000L)
        }
    }
}

private data class Undelivered(val status: String, val error: String? = null)

private suspend fun OutboxEntity.deliver(
    dispatch: suspend (JsonObject) -> JsonElement,
    onAccepted: suspend (OutboxEntity, Long) -> Unit,
): Undelivered? {
    val command = if (answer != null) {
        T3Commands.respondUserInput(threadId, answer.requestId, answer.answers, commandId)
    } else {
        T3Commands.messageDispatch(commandId, threadId, messageId, text, dispatchMode, targetRunId, modelSelectionJson)
    }
    val receipt = try {
        dispatch(command) as? JsonObject
    } catch (failure: Exception) {
        // A request deadline can expire while the environment worker is still active.
        currentCoroutineContext().ensureActive()
        if (failure !is RpcFailureException) return Undelivered("confirming")
        val reason = failure.reason(commandId, command.getValue("type"))
        return when {
            reason == "NodeAsleep" -> Undelivered(if (status == "pending") "pending" else status)
            reason in temporaryBackendErrors -> Undelivered("confirming")
            reason == "OrchestratorCommandPreviouslyRejectedError" ||
                reason == "OrchestratorCommandRejectedError" -> Undelivered("rejected", error ?: failure.message)
            // The first dispatch error can precede *or follow* a commit. Ask once
            // with identical IDs to recover either the acceptance or the rejection.
            reason == "OrchestratorDispatchError" && status == "pending" ->
                Undelivered("confirming", failure.message)
            status == "pending" && reason in unrecordedRefusals -> Undelivered("refused", failure.message)
            else -> Undelivered("failed", failure.message)
        }
    }
    val queued = receipt?.get("queued")
    if (queued == JsonPrimitive(true)) return Undelivered("queued")
    if (receipt == null || !receipt.confirmsCommand(commandId) || (answer != null && !receipt.isLiveReceipt())) {
        return Undelivered("failed", "Unexpected server receipt")
    }
    onAccepted(this, checkNotNull((receipt.getValue("sequence") as JsonPrimitive).longOrNull))
    return null
}

internal fun JsonElement?.confirmsCommand(commandId: String): Boolean {
    val receipt = this as? JsonObject ?: return false
    val id = receipt["commandId"]
    val sequence = receipt["sequence"] as? JsonPrimitive ?: return false
    return (id == null || id == JsonPrimitive(commandId)) && !sequence.isString &&
        (sequence.longOrNull ?: -1L) >= 0L &&
        listOf("queued", "cached", "offline").all { receipt[it] == null || receipt[it] == JsonPrimitive(false) }
}

private val unrecordedRefusals = setOf(
    "EnvironmentAuthorizationError",
    "ProviderInputTooLongError",
    "OrchestratorThreadAboveModeLimitError",
    "OrchestratorRuntimeModeAboveCeilingError",
)

private val temporaryBackendErrors = setOf("LocalBackendDisconnected", "LocalBackendUnavailable", "UpstreamDisconnected")

private fun RpcFailureException.reason(commandId: String, commandType: JsonElement): String? {
    if (tag == "defect") return null
    val failure = (if (rawCause is JsonArray) rawCause.singleOrNull() else rawCause) as? JsonObject
    if (failure?.get("_tag") != JsonPrimitive("Fail")) return null
    val error = failure["error"] as? JsonObject ?: return null
    val name = (error["_tag"] as? JsonPrimitive)?.contentOrNull
    if (name == "NodeAsleep" || name == "EnvironmentAuthorizationError" || name in temporaryBackendErrors) return name
    if (error["_tag"] != JsonPrimitive("OrchestrationV2DispatchCommandError") ||
        error["commandId"] != JsonPrimitive(commandId) || error["commandType"] != commandType
    ) return null
    // Schema.Defect encodes a tagged error as { name, message }.
    val cause = error["cause"] as? JsonObject ?: return null
    return ((cause["name"] ?: cause["_tag"]) as? JsonPrimitive)?.contentOrNull
}

internal fun OutboxEntity.retry(runningRunId: String?, asFollowUp: Boolean): OutboxEntity {
    if (status == "failed") return copy(status = "confirming", error = null)
    check(status == "rejected" || status == "refused")
    if (dispatchMode == "steer_active" && !asFollowUp) {
        check(targetRunId != null && targetRunId == runningRunId) {
            "The running turn changed. Check the thread before trying again."
        }
    }
    return copy(
        status = "pending",
        error = null,
        commandId = if (status == "rejected") T3Commands.newCommandId() else commandId,
        // A suggested draft keeps its id: another device may have sent it since.
        messageId = if (status == "rejected" && !messageId.startsWith(ThreadSuggestion.MESSAGE_ID_PREFIX)) {
            T3Commands.newMessageId()
        } else messageId,
        dispatchMode = if (asFollowUp) "queue_after_active" else dispatchMode,
        targetRunId = if (asFollowUp) null else targetRunId,
        createdAt = System.currentTimeMillis(),
    )
}
