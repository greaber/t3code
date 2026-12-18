package codes.t3.android.sync

import androidx.room.withTransaction
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.T3Database
import codes.t3.android.data.ThreadEntity
import codes.t3.android.protocol.T3ProtocolParser

internal val PendingRequestEntity.isTerminal: Boolean
    get() = status == "resolved" || status == "cancelled" || status == "expired"

// Shell, detail and command receipts travel independently. A terminal record
// closes only the matching request, even if a different form has since opened.
internal suspend fun T3Database.withCurrentRequest(thread: ThreadEntity): ThreadEntity {
    if (thread.pendingRequestKind == "user_only") return thread
    val requestId = thread.pendingRequestId ?: return thread
    val known = pendingRequests().getById(thread.environmentId, thread.threadId, requestId) ?: return thread
    if (!known.isTerminal && known.status != "absent") return thread
    val next = pendingRequests().firstPending(thread.environmentId, thread.threadId)
    return thread.copy(
        hasPendingRequest = next != null,
        pendingRequestId = next?.requestId,
        pendingRequestKind = next?.kind,
    )
}

internal suspend fun T3Database.reconcileRequestBadge(
    envId: String, threadId: String, observed: PendingRequestEntity? = null,
) {
    val thread = threads().getById(envId, threadId) ?: return
    val updated = if (!thread.hasPendingRequest && observed?.status == "pending") {
        thread.copy(hasPendingRequest = true, pendingRequestId = observed.requestId, pendingRequestKind = observed.kind)
    } else withCurrentRequest(thread)
    if (updated != thread) threads().upsert(updated)
}

internal suspend fun T3Database.confirmRequest(
    envId: String, threadId: String, requestId: String, status: String,
) = withTransaction {
    val request = pendingRequests().getById(envId, threadId, requestId) ?: return@withTransaction
    if (!request.isTerminal) pendingRequests().upsert(request.copy(status = "resolved"))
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
