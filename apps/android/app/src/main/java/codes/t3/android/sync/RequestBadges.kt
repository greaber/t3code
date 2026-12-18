package codes.t3.android.sync

import androidx.room.withTransaction
import codes.t3.android.data.PendingRequestEntity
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
)

private suspend fun T3Database.badgeState(thread: ThreadEntity) = BadgeState(
    thread.hasPendingRequest, thread.pendingRequestId, thread.pendingRequestKind, thread.archivedAt,
    pendingRequests().openRequests(thread.environmentId, thread.threadId),
)

private fun JsonObject.liveRows(threadId: String, after: Long): List<JsonObject>? {
    // Both sequence numbers come from the event log. A global read made after the
    // detail cannot predate the last event for this particular thread.
    if (!isLiveReceipt("snapshotSequence") || getValue("snapshotSequence").jsonPrimitive.long < after) return null
    return (this["threads"] as? JsonArray)?.filterIsInstance<JsonObject>()
        ?.filter { it["id"] == JsonPrimitive(threadId) }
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
): Set<String> {
    val before = withTransaction {
        threads().getById(envId, threadId)?.let { badgeState(it) }
    } ?: return emptySet()
    if (!before.hasBadge && before.open.isEmpty() && alerted.isEmpty()) return emptySet()
    val snapshot = try {
        reload()
    } catch (error: RpcFailureException) {
        if (!error.confirmsMissingThread(threadId)) throw error
        val removed = withTransaction {
            val thread = threads().getById(envId, threadId) ?: return@withTransaction false
            if (badgeState(thread) != before) return@withTransaction false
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
    val requests = T3ProtocolParser.parseRuntimeRequests(projection)
    if (!requests.completeRequests(raw.size)) return emptySet()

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

    return withTransaction {
        val thread = threads().getById(envId, threadId) ?: return@withTransaction emptySet()
        val current = badgeState(thread)
        // Another writer may have resolved a request, installed a form, or changed
        // the archived location while these independent RPCs were in flight.
        val unchanged = current == before && (thread.lastSyncedSequence ?: 0L) <= sequence
        val closed = mutableSetOf<String>()
        val ids = requests.mapTo(mutableSetOf()) { it.requestId }
        for (request in requests) {
            val id = request.requestId
            if (!unchanged && (request.status != "pending" || current.id != id || current.open.any { it.requestId == id })) continue
            if (request.status != "pending" && listed.pendingRequestId == id) continue
            val result = mergeRequest(request.toEntity(envId, threadId, sequence))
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
                    mergeRequest(previous.copy(status = "absent", observedSequence = sequence))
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
    }
}
