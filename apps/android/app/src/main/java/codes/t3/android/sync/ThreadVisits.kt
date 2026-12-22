package codes.t3.android.sync

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The visit time a server stores for Mark unread. */
internal const val MARKED_UNREAD_AT = 0L

internal const val VISIT_REPEAT_MS = 5 * 60_000L
private const val VISIT_RETRY_MS = 10_000L

internal data class VisitedThread(val environmentId: String, val threadId: String)

/** What to tell the server. [openedAgoMs] is null for a thread that was already on screen. */
internal data class ThreadVisit(val thread: VisitedThread, val openedAgoMs: Long?, val serverRecordsTime: Boolean)

/**
 * Tells the server when the user looks at a thread: when they choose it, then every few minutes while
 * it shows. Coming back to the app is a look, not a choice, so it leaves Mark unread alone.
 */
internal class ThreadVisits(
    private val scope: CoroutineScope,
    private val elapsed: () -> Long,
    /** Waits for the server's current list. True when it records visits at its own time and keeps marks. */
    private val awaitServer: suspend (environmentId: String) -> Boolean,
    private val isMarkedUnread: suspend (VisitedThread) -> Boolean,
    private val send: suspend (ThreadVisit) -> Unit,
) {
    private class Opening(val thread: VisitedThread, val at: Long)

    // Kept until the server hears of it, so an open made offline is sent once it reconnects.
    @Volatile
    private var opening: Opening? = null
    private var shown: VisitedThread? = null
    private var job: Job? = null

    /** The user chose this thread, which may already be on screen. */
    @Synchronized
    fun open(thread: VisitedThread) {
        opening = Opening(thread, elapsed())
        if (shown == thread) show(thread)
    }

    @Synchronized
    fun show(thread: VisitedThread?) {
        shown = thread
        job?.cancel()
        job = thread?.let { scope.launch { report(it) } }
    }

    private suspend fun report(thread: VisitedThread) {
        while (true) {
            val serverRecordsTime = awaitServer(thread.environmentId)
            val open = opening?.takeIf { it.thread == thread }
            val done = try {
                // Older servers take every visit for an open, so they get one each time the thread shows.
                if (open != null || !serverRecordsTime || !isMarkedUnread(thread)) {
                    val openedAgo = if (open != null) elapsed() - open.at else 0L.takeIf { !serverRecordsTime }
                    send(ThreadVisit(thread, openedAgo, serverRecordsTime))
                }
                true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
            if (done && opening === open) opening = null
            if (done && !serverRecordsTime) return
            delay(if (done) VISIT_REPEAT_MS else VISIT_RETRY_MS)
        }
    }
}
