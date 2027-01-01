package codes.t3.android.sync

import androidx.room.withTransaction
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.T3Database
import codes.t3.android.data.ThreadEntity
import codes.t3.android.protocol.ParsedRuntimeRequest
import codes.t3.android.protocol.T3ProtocolParser
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private val terminalStatuses = setOf("resolved", "cancelled", "expired")

internal val PendingRequestEntity.isTerminal: Boolean get() = status in terminalStatuses

internal fun ParsedRuntimeRequest.toEntity(envId: String, threadId: String, sequence: Long) =
    PendingRequestEntity(
        envId, threadId, requestId, kind, title, prompt, reason, payloadJson, status, createdAt, sequence,
    )

internal fun List<ParsedRuntimeRequest>.completeRequests(raw: JsonArray?) =
    raw != null && size == raw.size && raw.none { it !is JsonObject || it.isFallback() } &&
        distinctBy { it.requestId }.size == size &&
        all { it.requestId.isNotBlank() && (it.status == "pending" || it.status in terminalStatuses) }

// Secret and link prompts use the turn item ID in the list and have no runtime
// request. Keep only the explicit result. A waiting card can outlive its run.
internal fun JsonObject.userCardResult(includeWaiting: Boolean = false): ParsedRuntimeRequest? {
    val result = when ((get("type") as? JsonPrimitive)?.content) {
        "secret_request" -> (get("secretStatus") as? JsonPrimitive)?.content
            ?.takeIf { it in setOf("pending", "saved", "declined", "cancelled") }
        "link_request" -> (get("linkStatus") as? JsonPrimitive)?.content
            ?.takeIf { it in setOf("pending", "linked", "declined", "cancelled", "failed") }
        else -> null
    } ?: return null
    val id = (get("id") as? JsonPrimitive)?.takeIf { it.isString && it.content.isNotBlank() } ?: return null
    if (isFallback()) return null
    val status = when (result) {
        "pending" -> if (includeWaiting && get("status") == JsonPrimitive("waiting")) "pending" else return null
        "saved", "linked" -> "resolved"
        else -> "cancelled"
    }
    return ParsedRuntimeRequest(id.content, "user_only", "", null, null, "{}", status, 0)
}

internal fun JsonObject.userCardResults(includeWaiting: Boolean = false) = buildMap {
    for (field in listOf("turnItems", "visibleTurnItems")) {
        for (element in this@userCardResults[field] as? JsonArray ?: continue) {
            val wrapper = element as? JsonObject ?: continue
            if (wrapper.isFallback()) continue
            val card = (wrapper["item"] as? JsonObject ?: wrapper).userCardResult(includeWaiting) ?: continue
            put(card.requestId, card)
        }
    }
}.values

// The list covers the whole server. Compare evidence about the same request only.
// An inferred absence may be corrected by newer detail. A receipt stays final until a server restore.
internal fun PendingRequestEntity.mergeRequest(incoming: PendingRequestEntity): PendingRequestEntity {
    if (isTerminal) return this
    if (incoming.observedSequence < observedSequence) {
        if (status in setOf("absent", "unverified") && incoming.isTerminal) {
            return mergeRequest(incoming.copy(observedSequence = observedSequence))
        }
        // A later runtime envelope may arrive first and have no question or approval form.
        if (status != "pending" || incoming.status != "pending" ||
            T3ProtocolParser.requestItemId(payloadJson) != null ||
            T3ProtocolParser.requestItemId(incoming.payloadJson) == null
        ) return this
        return incoming.mergeRequest(this)
    }
    if (incoming.status == "absent") return copy(status = "absent", observedSequence = incoming.observedSequence)
    if (status == "absent" && incoming.status == "pending" && observedSequence == incoming.observedSequence) return this
    val previous = runCatching { Json.parseToJsonElement(payloadJson) as? JsonObject }.getOrNull()
    val payload = Json.parseToJsonElement(incoming.payloadJson) as JsonObject
    val mergedKind = if (incoming.kind == "approval" && kind.isNotBlank()) kind else incoming.kind
    return incoming.copy(
        kind = mergedKind,
        createdAt = incoming.createdAt.takeIf { it > 0L } ?: createdAt,
        title = if (incoming.title == "Approval Required" && title.isNotBlank()) title else incoming.title,
        prompt = incoming.prompt ?: prompt,
        reason = incoming.reason ?: reason,
        payloadJson = if (mergedKind == "user_input") {
            T3ProtocolParser.questionPayload(payload, previous)
        } else T3ProtocolParser.approvalPayload(payload, previous),
    )
}

// Must run in the transaction that updates the thread, including for verification reads.
internal suspend fun T3Database.mergeRequest(
    incoming: PendingRequestEntity, restored: Boolean = false,
): PendingRequestEntity {
    val dao = pendingRequests()
    val old = dao.getById(incoming.environmentId, incoming.threadId, incoming.requestId)
    val next = if (old == null || restored) incoming else old.mergeRequest(incoming)
    if (old != next) dao.upsert(next)
    return next
}

internal fun ThreadEntity.withBadge(id: String?, kind: String?, pending: Boolean = id != null) =
    copy(
        hasPendingRequest = pending, pendingRequestId = id, pendingRequestKind = kind,
        sidebar = if (id == pendingRequestId) sidebar else sidebar.copy(questions = null),
    )

// An empty shell row is only half of an absence check. Keep its old badge until the
// bounded window agrees, or until a positive resolution identifies the exact request.
private suspend fun T3Database.listBadge(
    thread: ThreadEntity, previous: ThreadEntity? = null, liveSequence: Long? = null,
): ThreadEntity {
    val candidate = if (!thread.hasPendingRequest && previous?.hasPendingRequest == true) {
        thread.withBadge(previous.pendingRequestId, previous.pendingRequestKind, true)
    } else thread
    val requestId = candidate.pendingRequestId ?: return candidate
    val known = pendingRequests().getById(thread.environmentId, thread.threadId, requestId) ?: return candidate
    if (known.status == "absent" && thread.hasPendingRequest && liveSequence != null &&
        liveSequence > known.observedSequence
    ) {
        // A live listing supersedes inferred absence, but cannot supply a missing form.
        mergeRequest(known.copy(status = "unverified"))
        return candidate
    }
    if (!known.isTerminal && known.status != "absent") return candidate
    if (previous?.hasPendingRequest == true && previous.pendingRequestId != requestId) {
        return listBadge(thread.withBadge(previous.pendingRequestId, previous.pendingRequestKind, true))
    }
    return thread.withBadge(null, null)
}

internal suspend fun T3Database.withCurrentRequest(
    thread: ThreadEntity, previous: ThreadEntity? = null, liveSequence: Long? = null,
    hasDetail: Boolean = true,
): ThreadEntity {
    val current = listBadge(thread, previous, liveSequence)
    // Match the server's approval priority even if the form arrived before its list row.
    if (!hasDetail || current.hasPendingRequest &&
        current.pendingRequestKind != "user_input" && current.pendingRequestKind != "user_only"
    ) return current
    val next = pendingRequests().firstPending(thread.environmentId, thread.threadId) ?: return current
    return if (current.hasPendingRequest && next.kind == "user_input") current
        else current.withBadge(next.requestId, next.kind)
}

internal suspend fun T3Database.reconcileRequestBadge(envId: String, threadId: String) {
    val thread = threads().getById(envId, threadId) ?: return
    val updated = withCurrentRequest(thread)
    if (updated != thread) threads().upsert(updated)
}

internal suspend fun T3Database.confirmRequest(
    envId: String, threadId: String, requestId: String, status: String, sequence: Long = 0L,
) = withTransaction {
    val request = pendingRequests().getById(envId, threadId, requestId) ?: return@withTransaction
    mergeRequest(request.copy(status = "resolved", observedSequence = maxOf(sequence, request.observedSequence)))
    reconcileRequestBadge(envId, threadId)
    val id = T3ProtocolParser.requestItemId(request.payloadJson) ?: return@withTransaction
    val item = threadItems().getById(envId, threadId, id) ?: return@withTransaction
    if (item.status !in setOf("waiting", "pending", "running")) return@withTransaction
    val title = when (item.type) {
        "user_input_request" -> T3ProtocolParser.questionTitle(status)
        "approval_request" -> "Approval resolved"
        else -> return@withTransaction
    }
    threadItems().upsert(item.copy(status = status, title = title))
}
