package codes.t3.android.sync

import androidx.room.withTransaction
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.RequestBadgeRow
import codes.t3.android.data.T3Database
import codes.t3.android.protocol.ParsedRuntimeRequest
import codes.t3.android.protocol.RpcFailureException
import codes.t3.android.protocol.T3ProtocolParser
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull

internal fun JsonObject.isFallback() =
    listOf("queued", "cached", "offline").any { (this[it] as? JsonPrimitive)?.booleanOrNull == true }

internal fun JsonElement.isLiveReceipt(sequence: String = "sequence"): Boolean {
    if (this !is JsonObject) return false
    val value = this[sequence] as? JsonPrimitive ?: return false
    return !value.isString && (value.longOrNull ?: 0L) > 0 && !isFallback()
}

internal fun JsonObject.isBoundedSnapshot(): Boolean {
    if (!isLiveReceipt("snapshotSequence")) return false
    val cursor = this["historyCursor"] as? JsonPrimitive ?: return false
    // A complete first page includes an explicit null cursor. The t3-link fallback omits it.
    return (cursor.isString && cursor.content.isNotBlank()) ||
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

internal suspend fun T3Database.removeThread(envId: String, threadId: String) {
    threads().delete(envId, threadId)
    threadItems().deleteByThread(envId, threadId)
    pendingRequests().deleteByThread(envId, threadId)
}

internal suspend fun T3Database.refreshRequestBadge(
    envId: String,
    threadId: String,
    reload: suspend () -> JsonObject,
    loadFamily: suspend () -> JsonObject,
    loadArchive: suspend () -> JsonObject? = { null },
    onDeleted: () -> Unit = {},
): Set<String> {
    val before = threads().getRequestBadges(envId, threadId)
    if (before.isEmpty()) return emptySet()
    val snapshot = try {
        reload()
    } catch (error: RpcFailureException) {
        if (!error.confirmsMissingThread(threadId)) throw error
        val removed = withTransaction {
            if (threads().getRequestBadges(envId, threadId) != before) return@withTransaction false
            removeThread(envId, threadId)
            true
        }
        if (removed) onDeleted()
        return emptySet()
    }
    if (!snapshot.isBoundedSnapshot()) return emptySet()
    if ("threadId" in snapshot && snapshot["threadId"] != JsonPrimitive(threadId)) return emptySet()
    val projection = snapshot["projection"] as? JsonObject ?: return emptySet()
    val detail = projection["thread"] as? JsonObject ?: return emptySet()
    if (detail["id"] != JsonPrimitive(threadId) || projection.isFallback() || detail.isFallback()) return emptySet()
    val raw = projection["runtimeRequests"] as? JsonArray ?: return emptySet()
    val requests = T3ProtocolParser.parseRuntimeRequests(projection)
    if (requests.size != raw.size || requests.any { it.status !in requestStatuses } ||
        requests.distinctBy { it.requestId }.size != requests.size
    ) return emptySet()

    // The family RPC only returns active threads. Neither it nor the archive RPC
    // can be served by t3-link's offline mirror.
    val active = if ((detail["archivedAt"] as? JsonPrimitive)?.contentOrNull != null) {
        emptyList()
    } else {
        loadFamily().liveRows(threadId) ?: return emptySet()
    }
    val archived = active.isEmpty()
    val rows = if (archived) loadArchive()?.liveRows(threadId) else active
    val row = rows?.singleOrNull()?.takeUnless { it.isFallback() } ?: return emptySet()
    val summary = row["pendingRuntimeRequest"] ?: return emptySet()
    if (summary !is JsonObject && summary != JsonNull) return emptySet()
    val listed = T3ProtocolParser.parseThreadShell(row, forcedArchived = archived) ?: return emptySet()
    val known = before.requestIds()
    val pending = requests.filter { it.status == "pending" }
    val resolved = requests.filter {
        it.status != "pending" && it.requestId != listed.pendingRequestId && it.requestId in known
    }

    return withTransaction {
        val current = threads().getRequestBadges(envId, threadId)
        val thread = threads().getShellCursor(envId, threadId) ?: return@withTransaction emptySet()
        // The set can look unchanged when a different request both arrived and
        // was answered during the reads. Check its own stored status as well.
        val gone = known - current.requestIds()
        suspend fun canOpen(id: String) =
            id !in gone && pendingRequests().getStatus(envId, threadId, id) !in terminalStatuses

        val open = pending.filter { canOpen(it.requestId) }.map { it.toEntity(envId, threadId) }
        val unchanged = current == before
        if ((unchanged || (!thread.hasPendingRequest && listed.hasPendingRequest)) &&
            (listed.pendingRequestId == null || canOpen(listed.pendingRequestId))
        ) {
            threads().updateRequestSummary(
                envId, threadId, listed.hasPendingRequest, listed.pendingRequestKind, listed.pendingRequestId,
                if (unchanged) listed.archivedAt else thread.archivedAt,
            )
        }
        if (!unchanged) {
            pendingRequests().insertMissing(open)
            return@withTransaction emptySet()
        }
        pendingRequests().upsertAll(open)
        if (listed.hasPendingRequest && listed.pendingRequestId.isNullOrBlank()) return@withTransaction emptySet()

        // Bounded history retains every pending request. A missing ID can lose its
        // form, but only an explicit resolution can cancel its notification.
        pendingRequests().upsertAll(resolved.map { it.toEntity(envId, threadId) })
        val present = requests.mapTo(mutableSetOf()) { it.requestId }
        for (id in known) {
            if (id != listed.pendingRequestId && id !in present) pendingRequests().deletePending(envId, threadId, id)
        }
        resolved.mapTo(mutableSetOf()) { it.requestId }
    }
}

private fun JsonObject.liveRows(threadId: String): List<JsonObject>? {
    if (!isLiveReceipt("snapshotSequence")) return null
    return (this["threads"] as? JsonArray)?.filterIsInstance<JsonObject>()
        ?.filter { it["id"] == JsonPrimitive(threadId) }
}

private fun List<RequestBadgeRow>.requestIds() = flatMap { listOfNotNull(it.pendingRequestId, it.detailId) }.toSet()

internal val terminalStatuses = setOf("resolved", "cancelled", "expired")
private val requestStatuses = terminalStatuses + "pending"

internal fun ParsedRuntimeRequest.toEntity(envId: String, threadId: String) =
    PendingRequestEntity(
        environmentId = envId,
        threadId = threadId,
        requestId = requestId,
        kind = kind,
        title = title,
        prompt = prompt,
        reason = reason,
        payloadJson = payloadJson,
        status = status,
        createdAt = createdAt,
    )
