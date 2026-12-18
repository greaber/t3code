package codes.t3.android.sync

import codes.t3.android.data.RequestSummary
import java.util.concurrent.ConcurrentHashMap

// A list row names only the highest-priority request. A change of winner isn't a resolution.
internal fun RequestSummary.clearedRequestId(previous: RequestSummary?): String? =
    if (hasPendingRequest) null else previous?.pendingRequestId

internal class RequestAlerts(private val cancel: (String, String) -> Unit) {
    private val posted = ConcurrentHashMap<Pair<String, String>, Boolean>()

    suspend fun postOnce(
        threadId: String,
        requestId: String,
        userOnly: Boolean,
        stillPending: suspend () -> Boolean,
        post: () -> Unit,
    ) {
        val key = threadId to requestId
        if (posted.putIfAbsent(key, userOnly) != null) return
        if (!stillPending()) {
            posted.remove(key)
            return
        }
        post()
        // A concurrent detail write may have cancelled while Android was posting.
        if (key !in posted.keys) cancel(threadId, requestId)
    }

    fun resolve(threadId: String, requestId: String) {
        posted.remove(threadId to requestId)
        cancel(threadId, requestId)
    }

    fun clearThread(threadId: String, previousId: String?) {
        cancelMissing(threadId, previousId, pending = null)
    }

    fun reconcileDetails(threadId: String, previous: RequestSummary, pending: Set<String>) {
        cancelMissing(threadId, previous.pendingRequestId.takeUnless { previous.pendingRequestUserOnly }, pending)
    }

    private fun cancelMissing(threadId: String, previousId: String?, pending: Set<String>?) {
        // The last cached badge can have an alert left over from an earlier process.
        val ids = mutableSetOf<String>()
        if (previousId != null) ids.add(previousId)
        for ((key, userOnly) in posted) {
            if (key.first == threadId && (pending == null || !userOnly)) ids.add(key.second)
        }
        for (id in ids) if (pending == null || id !in pending) resolve(threadId, id)
    }
}
