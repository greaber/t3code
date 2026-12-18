package codes.t3.android.sync

import androidx.room.withTransaction
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.RequestObservation
import codes.t3.android.data.ThreadEntity
import codes.t3.android.data.T3Database
import codes.t3.android.protocol.RpcFailureException
import codes.t3.android.protocol.T3ProtocolParser
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull

private val fallbackFlags = listOf("queued", "cached", "offline")
internal fun JsonObject.isFallback() = fallbackFlags.any { it in this && this[it] != JsonPrimitive(false) }

internal fun JsonElement.isLiveReceipt(sequence: String = "sequence"): Boolean {
    if (this !is JsonObject) return false
    val value = this[sequence] as? JsonPrimitive ?: return false
    return !value.isString && (value.longOrNull ?: 0L) > 0 && !isFallback()
}

internal fun JsonObject.isBoundedSnapshot(): Boolean {
    if (!isLiveReceipt("snapshotSequence")) return false
    val cursor = this["historyCursor"] as? JsonPrimitive ?: return false
    // A complete first page includes an explicit null cursor. The t3-link fallback omits it.
    return (cursor.isString && cursor.content.isNotBlank() &&
        ("hasMoreHistory" !in this || this["hasMoreHistory"] == JsonPrimitive(true))) ||
        (cursor == JsonNull && this["hasMoreHistory"] == JsonPrimitive(false))
}

// Effect encodes nested errors as name/message pairs. A fork can fail to
// load because its parent is missing, so also identify the innermost thread.
internal fun RpcFailureException.confirmsMissingThread(threadId: String): Boolean {
    if (tag == "defect") return false
    val failure = when (val cause = rawCause) {
        is JsonArray -> cause.singleOrNull() as? JsonObject
        is JsonObject -> cause
        else -> null
    } ?: return false
    if (failure["_tag"] != JsonPrimitive("Fail") || failure.isFallback()) return false
    val error = failure["error"] as? JsonObject ?: return false
    if (error["_tag"] != JsonPrimitive("OrchestrationV2GetThreadProjectionError") ||
        error["threadId"] != JsonPrimitive(threadId) || error.isFallback()
    ) return false
    val projection = error["cause"] as? JsonObject ?: return false
    val missing = projection["cause"] as? JsonObject ?: return false
    return projection["name"] == JsonPrimitive("OrchestratorProjectionError") &&
        missing["name"] == JsonPrimitive("ProjectionStoreThreadNotFoundError") &&
        missing["message"] == JsonPrimitive("No orchestration projection exists for thread $threadId.") &&
        !projection.isFallback() && !missing.isFallback()
}

internal suspend fun T3Database.removeThreadData(envId: String, threadId: String) {
    threads().delete(envId, threadId)
    threadItems().deleteByThread(envId, threadId)
    pendingRequests().deleteByThread(envId, threadId)
}

private data class BadgeState(
    val hasBadge: Boolean,
    val id: String?,
    val kind: String?,
    val archivedAt: Long?,
    val open: List<PendingRequestEntity>,
    val ahead: List<RequestObservation>,
)

private suspend fun T3Database.badgeState(thread: ThreadEntity) = BadgeState(
    thread.hasPendingRequest, thread.pendingRequestId, thread.pendingRequestKind, thread.archivedAt,
    pendingRequests().openRequests(thread.environmentId, thread.threadId),
    pendingRequests().decisionsAheadOfReplay(thread.environmentId, thread.threadId, thread.lastSyncedSequence ?: 0L),
)

private fun JsonObject.liveRows(threadId: String, after: Long): List<JsonObject>? {
    // Both sequence numbers come from the event log. A global read made after the
    // detail cannot predate the last event for this particular thread.
    if (!isLiveReceipt("snapshotSequence") || getValue("snapshotSequence").jsonPrimitive.long < after) return null
    return (this["threads"] as? JsonArray)?.filterIsInstance<JsonObject>()
        ?.filter { it["id"] == JsonPrimitive(threadId) }
}

// Most foreground refreshes revisit the same actionable form. A matching list
// row lets us leave it alone without fetching the thread's whole bounded window.
private suspend fun BadgeState.stillWaiting(
    threadId: String, alerted: Set<String>, loadFamily: suspend () -> JsonObject,
): Boolean {
    if (!hasBadge || archivedAt != null || id == null || alerted.any { it != id }) return false
    val form = open.singleOrNull() ?: return false
    if (form.requestId != id || form.status != "pending") return false
    if (form.kind == "user_input") {
        if (T3ProtocolParser.parseQuestionsFromPayload(form.payloadJson).isEmpty()) return false
    } else if (T3ProtocolParser.approvalOptions(form.payloadJson).isEmpty()) return false
    val family = try {
        loadFamily()
    } catch (_: RpcFailureException) {
        return false
    }
    val row = family.liveRows(threadId, form.observedSequence)?.singleOrNull() ?: return false
    val summary = row["pendingRuntimeRequest"] as? JsonObject ?: return false
    return !row.isFallback() && !summary.isFallback() && summary["id"] == JsonPrimitive(id) &&
        summary["kind"] == JsonPrimitive(form.kind) && summary["userOnly"] != JsonPrimitive(true)
}

// Verification is deliberately independent of the timeline and its history cursor.
// Only a fresh bounded detail read followed by a matching live list row can retire
// an omitted request. A cached or unrecognized response leaves the phone untouched.
internal suspend fun T3Database.refreshRequestBadge(
    envId: String,
    threadId: String,
    reload: suspend () -> JsonObject,
    loadFamily: suspend () -> JsonObject,
    loadArchive: suspend () -> JsonObject? = { null },
    onDeleted: () -> Unit = {},
    alerted: Set<String> = emptySet(),
    suppressedId: String? = null,
    onConfirmed: suspend (ThreadEntity) -> Unit = {},
): Set<String> {
    val (before, cursor) = withTransaction {
        val thread = threads().getById(envId, threadId)
        thread?.let { badgeState(it) } to thread?.lastSyncedSequence
    }
    if (suppressedId == null) {
        if (alerted.isEmpty() && (before == null ||
                !before.hasBadge && before.open.isEmpty() && before.ahead.isEmpty())
        ) return emptySet()
        if (before?.stillWaiting(threadId, alerted, loadFamily) == true) return emptySet()
    }
    val snapshot = try {
        reload()
    } catch (error: RpcFailureException) {
        if (!error.confirmsMissingThread(threadId)) throw error
        val removed = withTransaction {
            val thread = threads().getById(envId, threadId)
            if (thread?.let { badgeState(it) } != before) return@withTransaction false
            removeThreadData(envId, threadId)
            true
        }
        if (removed) onDeleted()
        return emptySet()
    }
    if (!snapshot.isBoundedSnapshot()) return emptySet()
    if ("threadId" in snapshot && snapshot["threadId"] != JsonPrimitive(threadId)) return emptySet()
    val sequence = (snapshot["snapshotSequence"] as JsonPrimitive).longOrNull ?: return emptySet()
    val projection = snapshot["projection"] as? JsonObject ?: return emptySet()
    val detail = projection["thread"] as? JsonObject ?: return emptySet()
    if (detail["id"] != JsonPrimitive(threadId) || projection.isFallback() || detail.isFallback()) return emptySet()
    val raw = projection["runtimeRequests"] as? JsonArray ?: return emptySet()
    val runtime = T3ProtocolParser.parseRuntimeRequests(projection)
    if (!runtime.completeRequests(raw)) return emptySet()
    val requests = runtime + projection.userCardResults(includeWaiting = true)

    var archived = (detail["archivedAt"] as? JsonPrimitive)?.contentOrNull != null
    var list = (if (archived) loadArchive() else loadFamily()) ?: return emptySet()
    var rows = list.liveRows(threadId, sequence) ?: return emptySet()
    if (!archived && rows.isEmpty()) {
        archived = true
        list = loadArchive() ?: return emptySet()
        rows = list.liveRows(threadId, sequence) ?: return emptySet()
    }
    val row = rows.singleOrNull()?.takeUnless { it.isFallback() } ?: return emptySet()
    val summary = row["pendingRuntimeRequest"] ?: return emptySet()
    if (summary != JsonNull && (summary !is JsonObject || summary.isFallback())) return emptySet()
    val listed = T3ProtocolParser.parseThreadShell(row, forcedArchived = archived) ?: return emptySet()
    val confirmed = suppressedId != null && listed.pendingRequestId == suppressedId &&
        requests.any { it.requestId == suppressedId && it.status == "pending" }

    return withTransaction {
        val thread = threads().getById(envId, threadId)
        if (thread == null || before == null) {
            // The active list can drop an idle child while its alert is still in the tray.
            if (thread != null || before != null) return@withTransaction emptySet()
            return@withTransaction requests.mapNotNullTo(mutableSetOf()) { request ->
                request.requestId.takeIf { it in alerted && request.status != "pending" && listed.pendingRequestId != it }
            }
        }
        val current = badgeState(thread)
        // A restored child may never enter batch sync. Keep applying fresh reads
        // even after it is answered again, unless local replay moved in the meantime.
        val rewind = cursor != null && cursor > sequence && cursor == thread.lastSyncedSequence
        val unchanged = current == before && (rewind || (thread.lastSyncedSequence ?: 0L) <= sequence)
        val closed = mutableSetOf<String>()
        val ids = requests.mapTo(mutableSetOf()) { it.requestId }
        for (request in requests) {
            val id = request.requestId
            if (!unchanged && (request.status != "pending" || current.id != id || current.open.any { it.requestId == id })) continue
            if (request.status != "pending" && listed.pendingRequestId == id) continue
            // Either decision can predate a restore. Require agreement from both
            // reads before replacing any observation ahead of the live server.
            val restored = unchanged && if (request.status == "pending") {
                listed.pendingRequestId == id &&
                    (rewind || before.ahead.any { it.requestId == id && it.observedSequence > sequence })
            } else before.open.any { it.requestId == id && it.observedSequence > sequence }
            if (request.kind == "user_only" && request.status == "pending") {
                // A restored link or secret needs its badge, never a local answer form.
                if (restored && listed.pendingRequestKind == "user_only") {
                    pendingRequests().forgetRestoredCard(envId, threadId, id)
                }
                continue
            }
            val result = mergeRequest(request.toEntity(envId, threadId, sequence), restored)
            if (request.status != "pending" && result.isTerminal &&
                (id == current.id || id in alerted || current.open.any { it.requestId == id })
            ) closed += id
        }
        if (unchanged && (!listed.hasPendingRequest || !listed.pendingRequestId.isNullOrBlank())) {
            val known = current.open.associateByTo(mutableMapOf()) { it.requestId }
            current.id?.let { id ->
                if (id !in known && current.kind != "user_only") {
                    known[id] = PendingRequestEntity(
                        envId, threadId, id, current.kind.orEmpty(), "", null, null, "{}", "absent", thread.updatedAt,
                    )
                }
            }
            for ((id, previous) in known) {
                if (id !in ids && id != listed.pendingRequestId) {
                    mergeRequest(previous.copy(status = "absent", observedSequence = sequence),
                        restored = previous.observedSequence > sequence)
                }
            }
            val updated = thread.withBadge(listed.pendingRequestId, listed.pendingRequestKind, listed.hasPendingRequest)
                .copy(archivedAt = listed.archivedAt)
            if (thread != updated) {
                val listSequence = list.getValue("snapshotSequence").jsonPrimitive.long
                threads().upsert(withCurrentRequest(updated, liveSequence = listSequence))
            }
        }
        reconcileRequestBadge(envId, threadId)
        pendingRequests().trimClosed(envId, threadId)
        closed
    }.also {
        if (confirmed) {
            val rowAfterCheck = threads().getById(envId, threadId)
            if (rowAfterCheck != null && rowAfterCheck.pendingRequestId == suppressedId) onConfirmed(rowAfterCheck)
        }
    }
}
