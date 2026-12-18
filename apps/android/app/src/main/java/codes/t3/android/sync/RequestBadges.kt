package codes.t3.android.sync

import androidx.room.withTransaction
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.T3Database
import codes.t3.android.protocol.ParsedRuntimeRequest
import codes.t3.android.protocol.T3ProtocolParser
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull

internal fun JsonElement.isLiveReceipt(sequence: String = "sequence"): Boolean {
    if (this !is JsonObject) return false
    val value = this[sequence] as? JsonPrimitive ?: return false
    return !value.isString && (value.longOrNull ?: 0L) > 0 &&
        listOf("queued", "cached", "offline").none { (this[it] as? JsonPrimitive)?.booleanOrNull == true }
}

internal fun JsonObject.isBoundedSnapshot(): Boolean {
    if (!isLiveReceipt("snapshotSequence")) return false
    val cursor = this["historyCursor"] as? JsonPrimitive ?: return false
    // A complete first page includes an explicit null cursor. The t3-link fallback omits it.
    return (cursor.isString && cursor.content.isNotBlank()) ||
        (cursor == JsonNull && this["hasMoreHistory"] == JsonPrimitive(false))
}

internal suspend fun T3Database.refreshRequestBadge(
    envId: String,
    threadId: String,
    reload: suspend () -> JsonObject,
    loadFamily: suspend () -> JsonObject,
): Set<String> {
    val before = threads().getRequestBadges(envId, threadId)
    if (before.isEmpty()) return emptySet()
    val snapshot = reload()
    if (!snapshot.isBoundedSnapshot()) return emptySet()
    if ("threadId" in snapshot && snapshot["threadId"] != JsonPrimitive(threadId)) return emptySet()
    val projection = snapshot["projection"] as? JsonObject ?: return emptySet()
    if ((projection["thread"] as? JsonObject)?.get("id") != JsonPrimitive(threadId)) return emptySet()
    val raw = projection["runtimeRequests"] as? JsonArray ?: return emptySet()
    val requests = T3ProtocolParser.parseRuntimeRequests(projection)
    if (requests.size != raw.size || requests.any { it.status !in requestStatuses } ||
        requests.distinctBy { it.requestId }.size != requests.size
    ) return emptySet()

    // getThreadFamily has no offline mirror. Its row also covers link and secret cards,
    // which do not have a corresponding runtime request in the detail snapshot.
    val family = loadFamily()
    if (!family.isLiveReceipt("snapshotSequence")) return emptySet()
    val row = (family["threads"] as? JsonArray)?.filterIsInstance<JsonObject>()
        ?.singleOrNull { it["id"] == JsonPrimitive(threadId) } ?: return emptySet()
    val summary = row["pendingRuntimeRequest"] ?: return emptySet()
    val listed = summary as? JsonObject
    if (listed == null && summary != JsonNull) return emptySet()
    val listedId = (listed?.get("id") as? JsonPrimitive)?.contentOrNull
    if (listed != null && listedId.isNullOrBlank()) return emptySet()
    val pending = requests.filter { it.status == "pending" }.map { it.toEntity(envId, threadId) }
    val knownIds = before.flatMap { listOfNotNull(it.pendingRequestId, it.detailId) }.toSet()
    val resolved = requests.filter {
        it.status != "pending" && it.requestId != listedId && it.requestId in knownIds
    }.mapTo(mutableSetOf()) { it.requestId }

    return withTransaction {
        // An answer or a new request can arrive during either read. Keep new evidence
        // of a pending request, but only clear the exact state we set out to check.
        val current = threads().getRequestBadges(envId, threadId)
        if (current.isEmpty() && threads().getById(envId, threadId) == null) return@withTransaction emptySet()
        if (listed != null && (current == before || current.none { it.pendingRequestId != null })) {
            val kind = (listed["kind"] as? JsonPrimitive)?.contentOrNull
            threads().updateRequestSummary(envId, threadId, true, kind, listedId)
        }
        if (current != before) {
            pendingRequests().insertMissing(pending)
            return@withTransaction emptySet()
        }
        pendingRequests().upsertAll(pending)
        val clear = listed == null && pending.isEmpty()
        if (clear) threads().updateRequestSummary(envId, threadId, false, null, null)
        for (id in if (clear) knownIds else resolved) {
            pendingRequests().deletePending(envId, threadId, id)
        }
        // Absence from both reads clears a badge. Cancelling an alert needs an explicit resolution.
        resolved
    }
}

private val requestStatuses = setOf("pending", "resolved", "cancelled", "expired")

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
