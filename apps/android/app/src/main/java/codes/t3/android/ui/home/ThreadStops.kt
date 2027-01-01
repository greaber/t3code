package codes.t3.android.ui.home

import codes.t3.android.data.ThreadListRow
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.sync.threadContext
import codes.t3.android.ui.thread.ThreadKey
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.transformLatest

// Match the desktop grace between a run ending and a continuation arriving.
internal const val STOP_GRACE_MS = 5_000L

private fun SidebarRow.stopSilenced(end: Long): Boolean {
    val info = thread.sidebar
    // Auto-settlement on merge uses the last activity time, even for an unread result.
    val acknowledged = (thread.lastVisitedAt ?: 0L) >= end ||
        thread.settledOverride == "settled" && thread.settledAt != end
    val snoozedAt = info.snoozedAt ?: 0L
    // A new ask ends the snooze, so its run is news.
    val snoozed = shelf == Shelf.Snoozed || info.snoozedUntil != null &&
        end < info.snoozedUntil && end >= snoozedAt && (info.inboxStatus?.askedAt ?: 0L) <= snoozedAt
    return nested || shelf == Shelf.Archived || acknowledged || snoozed ||
        thread.hasPendingRequest && thread.pendingRequestKind != "auth_refresh" ||
        childRequest || info.hasGuestRequest == true
}

/** Says what the thread's card says, one line each. Android shows the first until the user expands it. */
internal fun SidebarRow.stopReason() = when {
    thread.runtime == "failed" -> "Thread failed · Review the error"
    thread.planReady -> "Plan ready for review"
    facts.isNotEmpty() -> facts.joinToString("\n") { it.text }
    shelf == Shelf.Settled -> "Ready for review"
    else -> "Ready for review · Settle or follow up"
}

internal class ThreadStops {
    private data class Seen(val handled: Long, val pending: Long? = null, val deadline: Long? = null)
    private val seen = mutableMapOf<ThreadKey, Seen>()

    fun observe(sidebar: Sidebar, now: Long, notify: (ThreadListRow) -> Unit): Long? {
        var next = Long.MAX_VALUE
        val retained = mutableSetOf<ThreadKey>()
        for (row in sidebar.rows) {
            val t = row.thread
            val key = t.key
            retained.add(key)
            val previous = seen[key]
            val info = t.sidebar
            val end = info.completedAt ?: 0L
            // A cached shell is a baseline for replay. Only a current list may start the timer.
            // Old databases and projection-only rows have no shell metadata to compare.
            if (t.environmentId !in sidebar.connected || info.sidebarStatus == null) {
                if (previous == null && info.sidebarStatus != null) seen[key] = Seen(end)
                if (previous?.deadline != null) seen[key] = previous.copy(deadline = null)
                continue
            }
            val silent = row.stopSilenced(end)
            val held = row.remoteWorking || row.waiting || info.quietStop == true ||
                t.runtime != "completed" && t.runtime != "failed"
            if (previous == null || silent || end <= previous.handled || held) {
                val handled = previous?.handled ?: 0L
                seen[key] = Seen(if (previous == null || silent) maxOf(handled, end) else handled)
                continue
            }
            val deadline = previous.deadline?.takeIf { previous.pending == end } ?: (now + STOP_GRACE_MS)
            if (deadline <= now) {
                seen[key] = Seen(end)
                notify(t)
            } else {
                seen[key] = Seen(previous.handled, end, deadline)
                next = minOf(next, deadline)
            }
        }
        seen.keys.retainAll(retained)
        return next.takeUnless { it == Long.MAX_VALUE }
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
internal suspend fun watchThreadStops(sync: T3SyncManager, sidebar: StateFlow<Sidebar>) {
    sync.preferences.flow.map { it.notificationsEnabled }.distinctUntilChanged().collectLatest { enabled ->
        if (!enabled) return@collectLatest
        val stops = ThreadStops()
        sidebar.transformLatest { list ->
            do {
                val ready = mutableListOf<ThreadListRow>()
                val next = stops.observe(list, System.currentTimeMillis()) { ready.add(it) }
                if (ready.isNotEmpty()) emit(ready)
                if (next == null) break
                delay((next - System.currentTimeMillis()).coerceAtLeast(1L))
            } while (true)
        }.collect { ready ->
            for (thread in ready) {
                val env = thread.environmentId
                val end = thread.sidebar.completedAt ?: continue
                val context = sync.db.threadContext(env, thread.projectId)
                val latest = sidebar.value.rows.find { it.thread.key == thread.key } ?: continue
                if (env !in sync.currentLists.value || sync.isFocused(env, thread.threadId) ||
                    latest.remoteWorking || latest.waiting || latest.stopSilenced(end) || latest.thread.sidebar.quietStop == true ||
                    latest.thread.sidebar.completedAt != end || latest.thread.runtime != thread.runtime
                ) continue
                sync.notifier.notifyThreadUpdate(env, thread.threadId, latest.thread.title, latest.stopReason(), context)
            }
        }
    }
}
