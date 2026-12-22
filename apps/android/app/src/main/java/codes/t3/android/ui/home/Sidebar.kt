package codes.t3.android.ui.home

import codes.t3.android.data.ThreadListRow
import codes.t3.android.protocol.ThreadRuntime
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
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transformLatest
import kotlin.math.abs

/** The visit time a server stores for Mark unread. */
private const val MARKED_UNREAD_AT = 0L

internal enum class Shelf { Pinned, Active, Working, Snoozed, Settled, Archived, Offline }

internal val ThreadListRow.key get() = ThreadKey(environmentId, threadId)
internal val ThreadListRow.runtime get() = sidebar.sidebarStatus ?: if (status == "idle") "ready" else status
private val ThreadListRow.running get() = runtime in ThreadRuntime.activeStatuses || runtime == "queued"

internal val ThreadListRow.planReady get() = interactionMode == "plan" && hasActionablePlan && !running

internal fun ThreadListRow.needsAttention(underParent: Boolean = true): Boolean {
    if (archivedAt != null || sidebar.finishedDelegateCard(pendingRequestKind)) return false
    val hasRequest = hasPendingRequest && pendingRequestKind != "auth_refresh"
    if (sidebar.sideChat == true) return hasRequest
    if (!isSubagent && (sidebar.parentEnvironmentId == null || !underParent)) {
        return hasRequest || planReady || sidebar.hasGuestRequest == true
    }
    // A coordinator handles ordinary child questions.
    return hasRequest && pendingRequestKind != "user_input" &&
        (sidebar.childRunLive ?: (runtime in ThreadRuntime.activeStatuses))
}

private val questionKinds = setOf("user_input", "user_only")

private fun ThreadListRow.snoozed(now: Long, childRequest: Boolean): Boolean {
    val until = sidebar.snoozedUntil ?: return false
    if (until <= now || childRequest || sidebar.hasGuestRequest == true) return false
    val since = sidebar.snoozedAt
    if (hasPendingRequest && (pendingRequestKind !in questionKinds ||
            since == null || sidebar.questionAt == null || sidebar.questionAt > since)
    ) return false
    return runtime != "failed" || (since != null && (sidebar.completedAt ?: updatedAt) <= since)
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
    val working: Boolean = false,
    /** When the user last saw the thread or one of its side chats. 0 once marked unread, null when the server doesn't say. */
    val seenAt: Long? = null,
) {
    val needsAttention get() = thread.needsAttention(nested)
    val markedUnread get() = thread.lastVisitedAt == MARKED_UNREAD_AT

    /** Mirrors client-runtime's canMarkThreadUnread. Older servers refuse a thread that is still working. */
    fun canMarkUnread(whileWorking: Boolean): Boolean = when {
        shelf == Shelf.Archived || shelf == Shelf.Offline -> false
        working && whileWorking -> true
        else -> thread.sidebar.completedAt != null && thread.runtime in setOf("completed", "failed", "idle")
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
) {
    val listed = rows.filter { !it.nested && it.shelf != Shelf.Archived }
    val searchable = rows.filter { !it.moved }
    val attention = searchable.filter { it.needsAttention }

    fun row(key: ThreadKey) = rows.find { it.thread.key == key }

    /** The row that shows when the user last saw [key]. A side chat counts for its parent. */
    fun seenRow(key: ThreadKey): SidebarRow? {
        val row = row(key)
        val parent = row?.thread?.sidebar?.takeIf { it.sideChat == true }?.parentThreadId ?: return row
        return row(ThreadKey(key.environmentId, parent))
    }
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
        val sideChatsSeenAt = mutableMapOf<ThreadKey, Long>()
        for (thread in enabled) {
            if (thread.archivedAt != null) continue
            if (thread.isSubagent) nested.add(thread.key)
            val parentId = thread.sidebar.parentThreadId ?: continue
            val parentEnv = thread.sidebar.parentEnvironmentId ?: thread.serverKey().environmentId
            val parent = byKey[ThreadKey(parentEnv, parentId)] ?: continue
            if (parent.key == thread.key) continue
            nested.add(thread.key)
            children.getOrPut(parent.key) { mutableListOf() }.add(thread)
            if (thread.sidebar.sideChat == true && thread.lastVisitedAt != null) {
                sideChatsSeenAt.merge(parent.key, thread.lastVisitedAt, ::maxOf)
            }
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
            val waitingForInput = childRequest || t.hasPendingRequest && t.pendingRequestKind != "auth_refresh" &&
                !info.finishedDelegateCard(t.pendingRequestKind)
            val plan = t.planReady
            val working = !waitingForInput && (remoteWorking || t.running || t.runtime == "idle" && !plan)
            val prev = states[key]
            // Don't bounce into Active between a run and its immediate continuation.
            val stale = info.completedAt != null && info.completedAt <= now - 60_000 && info.completedAt != prev?.endedAt
            val deadline = if (!working && prev?.working == true && !waitingForInput && !stale &&
                info.hasGuestRequest != true && !plan && info.hasError != true && t.runtime != "failed" &&
                placement == Shelf.Active && prev.placement == placement
            ) prev.deadline ?: (now + 2_000) else null
            val held = deadline != null && deadline > now
            if (held) wake = minOf(wake, deadline)
            val returnedAt = if (prev?.working == true && !working && !held) now else prev?.returnedAt
            states[key] = InboxState(working || held, deadline, returnedAt, info.completedAt, placement)
            val shelf = if (placement == Shelf.Active && (working || held)) Shelf.Working else placement
            val time = when (shelf) {
                Shelf.Pinned -> t.createdAt
                Shelf.Active -> maxOf(t.createdAt, info.unsettledAt ?: 0L, info.requestedAt ?: 0L,
                    info.completedAt ?: 0L, returnedAt ?: 0L)
                Shelf.Working -> maxOf(t.createdAt, info.sentAt ?: 0L)
                Shelf.Snoozed -> requireNotNull(info.snoozedUntil)
                Shelf.Settled -> t.settledAt ?: info.activityAt ?: t.updatedAt
                Shelf.Offline, Shelf.Archived -> t.archivedAt ?: t.updatedAt
            }
            val related = children[key].orEmpty().sortedWith(
                compareByDescending<ThreadListRow> { it.needsAttention() }.thenByDescending { it.createdAt },
            )
            val seenAt = if (t.lastVisitedAt == MARKED_UNREAD_AT) t.lastVisitedAt
                else listOfNotNull(t.lastVisitedAt, sideChatsSeenAt[key]).maxOrNull()
            SidebarRow(t, shelf, time, related, remoteWorking, moved || key in nested, childRequest, moved, working, seenAt)
        }
        val ordered = rows.sortedWith(compareBy<SidebarRow> { it.shelf }
            .thenBy(nullsLast()) { if (it.shelf == Shelf.Pinned) it.thread.sidebar.pinOrderKey else null }
            // The working thread unseen for longest leads.
            .thenBy(nullsLast()) { if (it.shelf == Shelf.Working) it.seenAt else null }
            .thenByDescending {
                when {
                    it.shelf == Shelf.Snoozed -> -it.timestamp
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
        .stateIn(scope, SharingStarted.Lazily, Sidebar())
}
