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
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapLatest
import kotlinx.coroutines.selects.onTimeout
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withContext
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

internal sealed interface QuestionState {
    data object Current : QuestionState
    data object Changed : QuestionState
    data object Unknown : QuestionState
    data class Answered(val sequence: Long) : QuestionState
}

internal fun QueuedAnswer.checkQuestion(threadId: String, snapshot: JsonObject): QuestionState {
    if (!snapshot.isBoundedSnapshot() || snapshot.isCachedSnapshot) return QuestionState.Unknown
    val sequence = (snapshot["snapshotSequence"] as JsonPrimitive).longOrNull ?: return QuestionState.Unknown
    val projection = snapshot["projection"] as? JsonObject ?: return QuestionState.Unknown
    if (("threadId" in snapshot && snapshot["threadId"] != JsonPrimitive(threadId)) ||
        (projection["thread"] as? JsonObject)?.get("id") != JsonPrimitive(threadId)
    ) return QuestionState.Unknown
    val raw = projection["runtimeRequests"] as? JsonArray ?: return QuestionState.Unknown
    val requests = T3ProtocolParser.parseRuntimeRequests(projection)
    if (!requests.completeRequests(raw)) return QuestionState.Unknown
    if (sequence < observedSequence) return QuestionState.Changed
    val request = requests.singleOrNull { it.requestId == requestId } ?: return QuestionState.Changed
    if (request.status == "resolved") {
        for (field in listOf("turnItems", "visibleTurnItems")) {
            for (row in (projection[field] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()) {
                val item = row["item"] as? JsonObject ?: row
                if (row.isFallback() || item.isFallback() || item["requestId"] != JsonPrimitive(requestId) ||
                    item["status"] != JsonPrimitive("completed")
                ) continue
                val reply = item["questionAnswer"] as? JsonObject ?: continue
                if (reply["requestId"] == JsonPrimitive(requestId) && reply["answers"] == answers) {
                    return QuestionState.Answered(sequence)
                }
            }
        }
    }
    if (request.status != "pending" || request.kind != "user_input") return QuestionState.Changed
    val current = raw.filterIsInstance<JsonObject>().singleOrNull { it["id"] == JsonPrimitive(requestId) }
    if (current?.get("status") != JsonPrimitive("pending")) return QuestionState.Unknown
    val capability = (current["responseCapability"] as? JsonObject)?.get("type")
    if (capability == JsonPrimitive("not_resumable") || (capability != null &&
        capability != JsonPrimitive(if (messageMode) "message" else "live")) ||
        T3ProtocolParser.isMessageQuestion(request.payloadJson) != messageMode
    ) return QuestionState.Changed
    val form = T3ProtocolParser.parseQuestionsFromPayload(request.payloadJson)
    return if (form == questions && form.isNotEmpty()) QuestionState.Current else QuestionState.Changed
}

@OptIn(ExperimentalCoroutinesApi::class)
internal suspend fun runTextOutbox(
    envId: String,
    outbox: OutboxDao,
    wake: ReceiveChannel<Unit>,
    probe: suspend () -> Unit,
    checkQuestion: suspend (OutboxEntity) -> QuestionState,
    onAccepted: suspend (OutboxEntity, Long) -> Unit,
    dispatch: suspend (JsonObject) -> JsonElement,
) = coroutineScope {
    outbox.recoverInterrupted(envId)
    suspend fun drain(items: List<OutboxEntity>): Boolean {
        for (item in items) {
            val question = if (item.answer == null) null else try {
                // Removing a waiting answer also interrupts its snapshot read,
                // so the next message in this conversation can proceed.
                outbox.observeForThread(envId, item.threadId)
                    .map { rows -> rows.any { it.commandId == item.commandId && it.status == item.status } }
                    .distinctUntilChanged()
                    .mapLatest { present -> if (present) checkQuestion(item) else null }
                    .first() ?: continue
            } catch (_: Exception) {
                currentCoroutineContext().ensureActive()
                QuestionState.Unknown
            }
            if (question == QuestionState.Unknown) return false
            if (outbox.claim(item.commandId, item.status) != 1) continue
            try {
                currentCoroutineContext().ensureActive()
                if (question is QuestionState.Answered && item.status != "pending") {
                    onAccepted(item, question.sequence)
                    continue
                }
                if (question == QuestionState.Changed || question is QuestionState.Answered) {
                    val notice = if (item.status == "pending") "Answer not sent. The question closed or changed."
                        else "The question closed or changed. Check the conversation for your answer."
                    outbox.finishAttempt(item.commandId, "refused", notice)
                    continue
                }
                val result = item.deliver(dispatch, onAccepted) ?: continue
                outbox.finishAttempt(item.commandId, result.status, result.error)
                if (result.status in setOf("queued", "pending", "confirming")) return false
            } catch (cancelled: CancellationException) {
                withContext(NonCancellable) {
                    val status = if (item.status == "queued") "queued" else "confirming"
                    outbox.finishAttempt(item.commandId, status, item.error)
                }
                throw cancelled
            }
        }
        return true
    }

    // Keep order within a conversation. A long question check must not
    // suspend the worker for another conversation, including new arrivals.
    val active = mutableMapOf<String, Deferred<Boolean>>()
    val waiting = mutableSetOf<String>()
    var backoffMs = 1_000L
    wake.receive()
    while (true) {
        outbox.deleteConfirmed(envId)
        val pending = outbox.getPendingForEnvironment(envId).groupBy { it.threadId }
        waiting.retainAll(pending.keys)
        val ready = pending.filterKeys { it !in active && it !in waiting }
        if (ready.isNotEmpty()) {
            // A local loopback socket can still be offline upstream.
            try {
                probe()
                for ((id, items) in ready) active[id] = async { drain(items) }
            } catch (_: Exception) {
                currentCoroutineContext().ensureActive()
                waiting.addAll(ready.keys)
            }
        }
        if (waiting.isEmpty() && active.isEmpty()) backoffMs = 1_000L
        select<Unit> {
            for ((id, job) in active) {
                job.onAwait { drained ->
                    active.remove(id)
                    if (!drained) waiting.add(id)
                }
            }
            wake.onReceive { waiting.clear() }
            if (waiting.isNotEmpty()) onTimeout(backoffMs) {
                waiting.clear()
                backoffMs = (backoffMs * 2).coerceAtMost(60_000L)
            }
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
        T3Commands.messageDispatch(
            commandId, threadId, messageId, text, dispatchMode, targetRunId, modelSelectionJson,
            insteadOfAnswering = insteadOfAnswering,
        )
    }
    val receipt = try {
        dispatch(command) as? JsonObject
    } catch (failure: Exception) {
        // A request deadline can expire while the environment worker is still active.
        currentCoroutineContext().ensureActive()
        if (failure !is RpcFailureException) return Undelivered("confirming")
        val reason = failure.reason(commandId, command.getValue("type"))
        return when {
            reason == "NodeAsleep" || reason == "LocalBackendUnavailable" -> Undelivered(status)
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
        insteadOfAnswering = if (asFollowUp) null else insteadOfAnswering,
        createdAt = System.currentTimeMillis(),
    )
}
