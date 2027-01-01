package codes.t3.android.ui.home

import codes.t3.android.data.SidebarInfo
import codes.t3.android.data.ThreadListRow
import codes.t3.android.protocol.ThreadRuntime
import codes.t3.android.protocol.ThreadSuggestion
import codes.t3.android.sync.MirrorRoutes
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.thread.ThreadKey
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transformLatest
import kotlin.math.abs

internal enum class Shelf { NeedsYou, Pinned, Active, Working, Snoozed, Settled, Archived, Offline }

internal val ThreadListRow.key get() = ThreadKey(environmentId, threadId)
internal val ThreadListRow.runtime get() = sidebar.sidebarStatus ?: if (status == "idle") "ready" else status
internal val ThreadListRow.running get() = runtime in ThreadRuntime.activeStatuses || runtime == "queued"

internal val ThreadListRow.hasOpenRequest get() = hasPendingRequest && pendingRequestKind != "auth_refresh"
internal val ThreadListRow.asks get() = !sidebar.inboxStatus?.asks.isNullOrEmpty()

/** Whether the latest run answers the user, rather than a wake or another agent's message. */
private val ThreadListRow.runAnswersUser get() = sidebar.sentAt != null && sidebar.sentAt >= (sidebar.requestedAt ?: 0L)

internal val ThreadListRow.planReady get() = interactionMode == "plan" && hasActionablePlan && !running

internal fun ThreadListRow.needsAttention(underParent: Boolean = true): Boolean {
    if (archivedAt != null || sidebar.finishedDelegateCard(pendingRequestKind)) return false
    val hasRequest = hasOpenRequest
    if (sidebar.sideChat == true) return hasRequest
    if (!isSubagent && (sidebar.parentEnvironmentId == null || !underParent)) {
        return hasRequest || planReady || sidebar.hasGuestRequest == true
    }
    // A coordinator handles ordinary child questions.
    return hasRequest && pendingRequestKind != "user_input" &&
        (sidebar.childRunLive ?: (runtime in ThreadRuntime.activeStatuses))
}

private val questionKinds = setOf("user_input", "user_only")

private fun ThreadListRow.failureWokeThread(since: Long?) =
    runtime == "failed" && (since == null || (sidebar.completedAt ?: updatedAt) > since)

internal fun ThreadListRow.hasUnseenScheduledWake(now: Long): Boolean {
    val until = sidebar.snoozedUntil ?: return false
    return settledOverride != "settled" && until <= now && until > (lastVisitedAt ?: 0L) &&
        until > (sidebar.completedAt ?: 0L) && !failureWokeThread(sidebar.snoozedAt)
}

private fun ThreadListRow.snoozed(now: Long, childRequest: Boolean, snooze: SidebarInfo = sidebar): Boolean {
    val until = snooze.snoozedUntil ?: return false
    if (until <= now || childRequest || sidebar.hasGuestRequest == true) return false
    val since = snooze.snoozedAt
    val askedAt = sidebar.inboxStatus?.askedAt
    if (askedAt != null && (since == null || askedAt > since)) return false
    if (hasPendingRequest && (pendingRequestKind !in questionKinds ||
            since == null || sidebar.questionAt == null || sidebar.questionAt > since)
    ) return false
    return !failureWokeThread(since)
}

internal data class SidebarRow(
    val thread: ThreadListRow,
    val shelf: Shelf,
    val timestamp: Long,
    val children: List<ThreadListRow>,
    val remoteWorking: Boolean,
    val nested: Boolean,
    val childRequest: Boolean,
    val moved: Boolean = false,
    val suggestion: ThreadSuggestion? = null,
    val facts: List<ThreadFact> = emptyList(),
    /** Its run ended, but it waits for what its agent reported and has nothing for the user yet. */
    val waiting: Boolean = false,
    /** When a reported wait last ran out, if the card says so. */
    val overdueAt: Long? = null,
) {
    val needsAttention get() = thread.needsAttention(nested)
    val asks get() = shelf == Shelf.NeedsYou && thread.asks

    /** A run ended since the user last opened the thread. Mirrors the web's hasUnseenCompletion. */
    val unread get() = !remoteWorking && thread.runtime in setOf("completed", "idle") &&
        thread.status !in setOf("interrupted", "cancelled") &&
        thread.lastVisitedAt != null && (thread.sidebar.completedAt ?: 0L) > thread.lastVisitedAt

    // Test the original snooze against any activity that arrived while Undo was visible.
    fun snoozeToRestore(before: SidebarInfo, now: Long): Long? = before.snoozedUntil?.takeIf {
        thread.snoozed(now, childRequest, before) && canSnooze(now)
    }

    /** Mirrors client-runtime's canSnooze: nothing here may be waiting to wake the thread at once. */
    fun canSnooze(now: Long): Boolean {
        val info = thread.sidebar
        if (childRequest || info.hasGuestRequest == true ||
            thread.hasPendingRequest && thread.pendingRequestKind !in questionKinds ||
            thread.runtime in setOf("preparing", "queued", "starting")
        ) return false
        // Your message may be waiting for its run. activityAt includes the run's start time.
        val sent = info.sentAt ?: return true
        val waiting = sent == info.activityAt && sent > (info.requestedAt ?: 0L) && sent > (info.completedAt ?: 0L)
        return !waiting || abs(now - sent) > 2 * 60_000
    }
}

internal data class Sidebar(
    val rows: List<SidebarRow> = emptyList(),
    val nextChange: Long? = null,
    val connected: Set<String> = emptySet(),
    val offline: List<ThreadListRow> = emptyList(),
    val loading: Boolean = false,
) {
    val listed = rows.filter { !it.nested && it.shelf != Shelf.Archived }
    val searchable = rows.filter { !it.moved }
    val attention = searchable.filter { it.needsAttention || it.asks }

    fun row(key: ThreadKey) = rows.find { it.thread.key == key }

    fun projectActivity(envId: String): Map<String, Long> = buildMap {
        for ((thread) in rows) {
            if (thread.environmentId != envId || thread.archivedAt != null) continue
            val activity = thread.sidebar.activityAt ?: thread.updatedAt
            put(thread.projectId, maxOf(get(thread.projectId) ?: 0L, activity))
        }
    }

    fun needsYou(open: ThreadKey) = NeedsYou(
        need = row(open)?.takeIf { it.shelf == Shelf.NeedsYou }?.let {
            if (it.suggestion != null) NeedsYou.Need.Suggestion else NeedsYou.Need.Answer
        },
        next = rows.find { it.shelf == Shelf.NeedsYou && it.thread.key != open }?.thread
            ?.let { NeedsYou.Next(it.key, it.title) },
    )
}

/** What the open thread wants from the user, and the first other thread that wants something. */
internal data class NeedsYou(val need: Need?, val next: Next?) {
    enum class Need { Suggestion, Answer }
    data class Next(val key: ThreadKey, val title: String)
}

private data class InboxState(
    val working: Boolean,
    val deadline: Long?,
    val returnedAt: Long?,
    val endedAt: Long?,
    val placement: Shelf,
)

// Mirrors client-runtime's default Working shelf. Keep transitions across visits to a conversation.
internal class SidebarOrder {
    private val states = mutableMapOf<ThreadKey, InboxState>()

    fun arrange(
        threads: List<ThreadListRow>,
        routes: MirrorRoutes,
        connected: Set<String>,
        now: Long,
    ): Sidebar {
        val enabled = threads.filter { it.environmentId in routes.activeIds }
        fun ThreadListRow.serverKey() = ThreadKey(routes.sourceId(environmentId) ?: environmentId, threadId)
        val byKey = enabled.filter { it.archivedAt == null }.associateBy { it.serverKey() }
        val nested = mutableSetOf<ThreadKey>()
        val children = mutableMapOf<ThreadKey, MutableList<ThreadListRow>>()
        val remote = mutableSetOf<ThreadKey>()
        for (thread in enabled) {
            if (thread.archivedAt != null) continue
            if (thread.isSubagent) nested.add(thread.key)
            val parentId = thread.sidebar.parentThreadId ?: continue
            val parentEnv = thread.sidebar.parentEnvironmentId ?: thread.serverKey().environmentId
            val parent = byKey[ThreadKey(parentEnv, parentId)] ?: continue
            if (parent.key == thread.key) continue
            nested.add(thread.key)
            children.getOrPut(parent.key) { mutableListOf() }.add(thread)
            // A cached child still holds the parent until a fresh list confirms its return.
            if (thread.sidebar.parentEnvironmentId != null && thread.sidebar.blockedOnThreadWait != true &&
                (thread.running || thread.runtime == "idle")
            ) remote.add(parent.key)
        }
        val continuations = enabled.filter { it.archivedAt == null && it.key !in nested }.mapTo(hashSetOf()) { it.serverKey() }
        val requests = mutableSetOf<ThreadKey>()
        for (thread in enabled) {
            if (thread.key !in nested || !thread.needsAttention()) continue
            var child = thread
            val visited = mutableSetOf(thread.key)
            while (true) {
                val id = child.sidebar.parentThreadId ?: break
                val env = child.sidebar.parentEnvironmentId ?: child.serverKey().environmentId
                val parent = byKey[ThreadKey(env, id)] ?: break
                if (!visited.add(parent.key)) break
                requests.add(parent.key)
                if (child !== thread) children.getOrPut(parent.key) { mutableListOf() }.add(thread)
                child = parent
            }
        }
        var wake = Long.MAX_VALUE
        states.keys.retainAll(enabled.mapTo(hashSetOf()) { it.key })
        val rows = enabled.map { t ->
            val info = t.sidebar
            val key = t.key
            val childRequest = key in requests
            val moved = info.continuedEnvironmentId != null && info.continuedThreadId != null &&
                ThreadKey(info.continuedEnvironmentId, info.continuedThreadId) in continuations
            val placement = when {
                t.archivedAt != null -> Shelf.Archived
                t.snoozed(now, childRequest) -> Shelf.Snoozed
                t.settledOverride == "settled" -> Shelf.Settled
                t.pinnedAt != null -> Shelf.Pinned
                else -> Shelf.Active
            }
            if (placement == Shelf.Snoozed) wake = minOf(wake, requireNotNull(info.snoozedUntil))
            val remoteWorking = key in remote && !t.running && t.runtime !in setOf("idle", "failed")
            val waitingForInput = childRequest || t.hasOpenRequest && !info.finishedDelegateCard(t.pendingRequestKind)
            val plan = t.planReady
            val status = info.inboxStatus
            val waits = status?.waitingFor.orEmpty()
            val active = remoteWorking || t.running
            // Background wakes must not move a thread with follow-ups in and out of the inbox, and work
            // on another machine is not this thread answering.
            val offers = !status?.followUps.isNullOrEmpty() && !(t.running && t.runAnswersUser)
            // An answer stays in the inbox until the user has read it, whatever woke the thread since.
            val unreadAnswer = t.lastVisitedAt != null && (info.answeredAt ?: 0L) > t.lastVisitedAt
            val overdueAt = waits.minOfOrNull { it.until }?.takeIf { it <= now }
            val working = !waitingForInput && !t.asks && !offers && !unreadAnswer && when {
                active -> true
                overdueAt != null -> false
                t.runtime == "idle" -> !plan
                else -> t.runtime == "completed" && waits.isNotEmpty() && !plan && info.hasGuestRequest != true
            }
            val prev = states[key]
            // Don't bounce into Active between a run and its immediate continuation.
            val stale = info.completedAt != null && info.completedAt <= now - 60_000 && info.completedAt != prev?.endedAt
            val deadline = if (!working && prev?.working == true && !waitingForInput && !t.asks && !stale &&
                info.hasGuestRequest != true && !plan && info.hasError != true && t.runtime != "failed" &&
                placement == Shelf.Active && prev.placement == placement
            ) prev.deadline ?: (now + 2_000) else null
            val held = deadline != null && deadline > now
            if (held) wake = minOf(wake, deadline)
            val returnedAt = if (prev?.working == true && !working && !held) now else prev?.returnedAt
            states[key] = InboxState(working || held, deadline, returnedAt, info.completedAt, placement)
            val suggestion = ThreadSuggestion.parse(info.suggestionJson)
            val shelf = when {
                (placement == Shelf.Active || placement == Shelf.Pinned) && !moved && key !in nested &&
                    (suggestion != null || waitingForInput || status?.askedAt != null) -> Shelf.NeedsYou
                placement == Shelf.Active && (working || held) -> Shelf.Working
                else -> placement
            }
            val time = when (shelf) {
                Shelf.NeedsYou -> when {
                    suggestion != null -> 0L
                    waitingForInput -> info.questionAt ?: t.updatedAt
                    else -> requireNotNull(status?.askedAt)
                }
                Shelf.Pinned -> t.createdAt
                Shelf.Active -> maxOf(t.createdAt, info.unsettledAt ?: 0L, info.requestedAt ?: 0L,
                    info.completedAt ?: 0L, overdueAt ?: 0L, returnedAt ?: 0L)
                Shelf.Working -> maxOf(t.createdAt, info.sentAt ?: 0L)
                Shelf.Snoozed -> requireNotNull(info.snoozedUntil)
                Shelf.Settled -> t.settledAt ?: info.activityAt ?: t.updatedAt
                Shelf.Offline, Shelf.Archived -> t.archivedAt ?: t.updatedAt
            }
            val listed = shelf <= Shelf.Working
            if (listed) waits.forEach { if (it.until > now) wake = minOf(wake, it.until) }
            val wantsUser = waitingForInput || plan || info.hasGuestRequest == true || suggestion != null
            val facts = if (listed) t.facts(now, remoteWorking, wantsUser) else emptyList()
            val related = children[key].orEmpty().sortedWith(
                compareByDescending<ThreadListRow> { it.needsAttention() }.thenByDescending { it.createdAt },
            )
            SidebarRow(t, shelf, time, related, remoteWorking, moved || key in nested, childRequest, moved, suggestion, facts,
                waiting = working && !active && waits.isNotEmpty() && suggestion == null,
                overdueAt = waits.filter { it.until <= now }.maxOfOrNull { it.until }.takeUnless { active })
        }
        val ordered = rows.sortedWith(compareBy<SidebarRow> { it.shelf }
            .thenBy(nullsLast()) { if (it.shelf == Shelf.Pinned) it.thread.sidebar.pinOrderKey else null }
            // Suggestions by their order, then the threads that want something else.
            .thenBy { if (it.shelf == Shelf.NeedsYou) it.suggestion?.order ?: Long.MAX_VALUE else 0L }
            .thenByDescending {
                when {
                    it.shelf == Shelf.Snoozed || it.shelf == Shelf.NeedsYou -> -it.timestamp
                    it.shelf == Shelf.Pinned && it.thread.sidebar.pinOrderKey != null -> 0L
                    else -> it.timestamp
                }
            }
            .thenBy { it.thread.threadId }
            .thenBy { routes.sourceId(it.thread.environmentId) ?: it.thread.environmentId })
        return Sidebar(ordered, wake.takeIf { it != Long.MAX_VALUE }, connected,
            threads.filter { it.environmentId !in routes.activeIds })
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
internal class HomeThreads(sync: T3SyncManager, scope: CoroutineScope) {
    private val order = SidebarOrder()
    val sidebar = combine(sync.db.threads().observeList().distinctUntilChanged(), sync.mirrorRoutes, sync.currentLists, ::Triple)
        .transformLatest { (threads, routes, connected) ->
            do {
                val model = order.arrange(threads, routes, connected, System.currentTimeMillis())
                emit(model)
                val wake = model.nextChange ?: break
                delay((wake - System.currentTimeMillis()).coerceAtLeast(1L))
            } while (true)
        }
        .flowOn(Dispatchers.Default)
        .stateIn(scope, SharingStarted.Lazily, Sidebar(loading = true))

    suspend fun projectActivity(envId: String) = sidebar.first { !it.loading }.projectActivity(envId)
}
