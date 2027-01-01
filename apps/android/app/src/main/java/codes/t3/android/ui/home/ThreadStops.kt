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

/** When the thread last had news: a run ended, or a wait ran out. */
private val SidebarRow.stoppedAt get() = maxOf(thread.sidebar.completedAt ?: 0L, overdueAt ?: 0L)

private val SidebarRow.overdueIsNews get() = (overdueAt ?: 0L) > (thread.sidebar.completedAt ?: 0L)

/** The status can arrive before the rest of the thread's row, so it alone doesn't tell that the run has ended. */
private val SidebarRow.runCompleted get() = thread.status == "completed" && thread.sidebar.completedAt != null

private val SidebarRow.background get() = remoteWorking || waiting || thread.runtime == "idle"

/** Work goes on, and nothing needs the user before it ends. A question or an overdue wait does. */
private val SidebarRow.held: Boolean
    get() {
        // Background work can also read as idle while a run goes on.
        val needsUser = runCompleted && (asks || overdueAt != null)
        return thread.sidebar.quietStop == true && !overdueIsNews || background && !needsUser ||
            thread.runtime !in setOf("completed", "failed", "idle")
    }

/** What the thread says in an alert. What the alert is for goes before what the thread still waits for. */
private val SidebarRow.lines: List<String>
    get() {
        val ranOut = thread.sidebar.inboxStatus?.waitingFor?.find { overdueIsNews && it.until == overdueAt }
        val (waits, news) = facts.partition { it.kind == ThreadFact.Kind.Waiting }
        return (listOfNotNull(ranOut?.let { "Overdue: ${it.what}" }) + news.map { it.text })
            .ifEmpty { listOf("Ready for review") }.plus(waits.map { it.text }).distinct()
    }

private data class News(val asks: List<String>, val followUps: List<String>, val askedAt: Long?, val overdueAt: Long?) {
    /**
     * Whether the user was asked something or a wait ran out since [said], even in the same words. A line
     * that is gone is no news: the user may have taken it off the card.
     */
    fun saysMoreThan(said: News?) = said == null || askedAt != null && askedAt != said.askedAt ||
        overdueAt != null && overdueAt != said.overdueAt ||
        !said.asks.containsAll(asks) || !said.followUps.containsAll(followUps)
}

/** A request with an alert of its own, which doesn't say what the thread's agent recorded. */
private val SidebarRow.hasRequest
    get() = thread.hasPendingRequest && thread.pendingRequestKind != "auth_refresh" ||
        childRequest || thread.sidebar.hasGuestRequest == true

/**
 * From what the agent recorded, because a snoozed card has no lines. Null while the user can't know it from
 * an alert yet: until the run has ended, and while a request comes first.
 */
private val SidebarRow.news: News?
    get() = thread.sidebar.inboxStatus
        .takeIf { runCompleted && !hasRequest }
        ?.let { News(it.asks, it.followUps, it.askedAt, overdueAt) }

private fun SidebarRow.stopSilenced(end: Long): Boolean {
    val info = thread.sidebar
    // Auto-settlement on merge uses the last activity time, even for an unread result.
    val acknowledged = (thread.lastVisitedAt ?: 0L) >= end ||
        thread.settledOverride == "settled" && thread.settledAt != end
    val snoozedAt = info.snoozedAt ?: 0L
    // A new ask ends the snooze, so its run is news.
    val snoozed = shelf == Shelf.Snoozed || info.snoozedUntil != null &&
        end < info.snoozedUntil && end >= snoozedAt && (info.inboxStatus?.askedAt ?: 0L) <= snoozedAt
    return nested || shelf == Shelf.Archived || acknowledged || snoozed || hasRequest
}

/** Says what the thread's card says, one line each. Android shows only the first until the user expands it. */
internal fun SidebarRow.stopReason(): String = when {
    thread.runtime == "failed" && !overdueIsNews -> "Thread failed · Review the error"
    thread.planReady && !overdueIsNews -> "Plan ready for review"
    facts.isNotEmpty() -> lines.joinToString("\n")
    shelf == Shelf.Settled -> "Ready for review"
    else -> "Ready for review · Settle or follow up"
}

internal class ThreadStops {
    private data class Seen(
        val handled: Long, val pending: Long? = null, val deadline: Long? = null, val said: News? = null,
    )
    private val seen = mutableMapOf<ThreadKey, Seen>()

    fun observe(sidebar: Sidebar, now: Long, notify: (SidebarRow) -> Unit): Long? {
        var next = Long.MAX_VALUE
        val retained = mutableSetOf<ThreadKey>()
        for (row in sidebar.rows) {
            val t = row.thread
            val key = t.key
            retained.add(key)
            val previous = seen[key]
            val info = t.sidebar
            val end = row.stoppedAt
            // A cached shell is a baseline for replay. Only a current list may start the timer.
            // Old databases and projection-only rows have no shell metadata to compare.
            if (t.environmentId !in sidebar.connected || info.sidebarStatus == null) {
                if (previous == null && info.sidebarStatus != null) seen[key] = Seen(end, said = row.news)
                if (previous?.deadline != null) seen[key] = previous.copy(deadline = null)
                continue
            }
            val silent = row.stopSilenced(end)
            if (previous == null || silent || end <= previous.handled || row.held) {
                val handled = previous?.handled ?: 0L
                // What the user saw or set aside counts as said, so a later run that ends with it has nothing new.
                seen[key] = if (previous == null || silent) Seen(maxOf(handled, end), said = row.news ?: previous?.said)
                    else Seen(handled, said = previous.said)
                continue
            }
            val deadline = previous.deadline?.takeIf { previous.pending == end } ?: (now + STOP_GRACE_MS)
            if (deadline <= now) {
                seen[key] = Seen(end, said = row.news ?: previous.said)
                // Each subagent that returns ends another run, which repeats the same question.
                if (!row.background || row.news?.saysMoreThan(previous.said) == true) notify(row)
            } else {
                seen[key] = Seen(previous.handled, end, deadline, previous.said)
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
                val ready = mutableListOf<SidebarRow>()
                val next = stops.observe(list, System.currentTimeMillis()) { ready.add(it) }
                if (ready.isNotEmpty()) emit(ready)
                if (next == null) break
                delay((next - System.currentTimeMillis()).coerceAtLeast(1L))
            } while (true)
        }.collect { ready ->
            for (row in ready) {
                val thread = row.thread
                val env = thread.environmentId
                val end = row.stoppedAt
                val context = sync.db.threadContext(env, thread.projectId)
                val latest = sidebar.value.rows.find { it.thread.key == thread.key } ?: continue
                if (env !in sync.currentLists.value || sync.isFocused(env, thread.threadId) ||
                    latest.held || latest.stopSilenced(end) || latest.stoppedAt != end || latest.thread.runtime != thread.runtime
                ) continue
                sync.notifier.notifyThreadUpdate(env, thread.threadId, latest.thread.title, latest.stopReason(), context)
            }
        }
    }
}
