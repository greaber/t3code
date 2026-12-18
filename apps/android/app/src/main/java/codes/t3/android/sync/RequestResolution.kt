package codes.t3.android.sync

import androidx.room.withTransaction
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.T3Database
import codes.t3.android.data.ThreadEntity
import codes.t3.android.protocol.ParsedRuntimeRequest
import codes.t3.android.protocol.T3ProtocolParser
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

private val terminalStatuses = setOf("resolved", "cancelled", "expired")

internal val PendingRequestEntity.isTerminal: Boolean get() = status in terminalStatuses

internal fun ParsedRuntimeRequest.toEntity(envId: String, threadId: String, sequence: Long) =
    PendingRequestEntity(
        envId, threadId, requestId, kind, title, prompt, reason, payloadJson, status, createdAt, sequence,
    )

internal fun List<ParsedRuntimeRequest>.completeRequests(rawCount: Int?) =
    size == rawCount && distinctBy { it.requestId }.size == size &&
        all { it.requestId.isNotBlank() && (it.status == "pending" || it.status in terminalStatuses) }

// The list covers the whole server. Compare evidence about the same request only.
// An inferred absence may be corrected by newer detail. A receipt stays final until a server restore.
internal fun PendingRequestEntity.mergeRequest(incoming: PendingRequestEntity): PendingRequestEntity {
    if (isTerminal) return this
    if (incoming.observedSequence < observedSequence) {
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
        title = if (incoming.title == "Approval Required" && title.isNotBlank()) title else incoming.title,
        prompt = incoming.prompt ?: prompt,
        reason = incoming.reason ?: reason,
        payloadJson = if (mergedKind == "user_input") {
            T3ProtocolParser.questionPayload(payload, previous)
        } else T3ProtocolParser.approvalPayload(payload, previous),
    )
}

// Must run in the transaction that updates the thread, including for verification reads.
internal suspend fun T3Database.mergeRequest(incoming: PendingRequestEntity): PendingRequestEntity {
    val dao = pendingRequests()
    val old = dao.getById(incoming.environmentId, incoming.threadId, incoming.requestId)
    val next = old?.mergeRequest(incoming) ?: incoming
    if (old != next) dao.upsert(next)
    return next
}

internal fun ThreadEntity.withBadge(id: String?, kind: String?, pending: Boolean = id != null) =
    copy(hasPendingRequest = pending, pendingRequestId = id, pendingRequestKind = kind)

// An empty shell row is only half of an absence check. Keep its old badge until the
// bounded window agrees, or until a positive resolution identifies the exact request.
internal suspend fun T3Database.withCurrentRequest(
    thread: ThreadEntity, previous: ThreadEntity? = null, liveSequence: Long? = null,
): ThreadEntity {
    val candidate = if (!thread.hasPendingRequest && previous?.hasPendingRequest == true) {
        thread.withBadge(previous.pendingRequestId, previous.pendingRequestKind, true)
    } else thread
    if (candidate.pendingRequestKind == "user_only") return candidate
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
        return withCurrentRequest(thread.withBadge(previous.pendingRequestId, previous.pendingRequestKind, true))
    }
    val next = pendingRequests().firstPending(thread.environmentId, thread.threadId)
    return thread.withBadge(next?.requestId, next?.kind)
}

internal suspend fun T3Database.reconcileRequestBadge(envId: String, threadId: String) {
    val thread = threads().getById(envId, threadId) ?: return
    val current = withCurrentRequest(thread)
    val next = pendingRequests().firstPending(envId, threadId)
    val updated = if (next != null && (!current.hasPendingRequest ||
            (current.pendingRequestKind == "user_input" && next.kind != "user_input"))
    ) current.withBadge(next.requestId, next.kind) else current
    if (updated != thread) threads().upsert(updated)
}

internal suspend fun T3Database.confirmRequest(
    envId: String, threadId: String, requestId: String, status: String,
) = withTransaction {
    val request = pendingRequests().getById(envId, threadId, requestId) ?: return@withTransaction
    mergeRequest(request.copy(status = "resolved"))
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
