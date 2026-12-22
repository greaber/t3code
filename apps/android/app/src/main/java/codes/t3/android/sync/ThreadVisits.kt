package codes.t3.android.sync

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** The visit time a server stores for Mark unread. */
internal const val MARKED_UNREAD_AT = 0L

internal const val VISIT_REPEAT_MS = 5 * 60_000L
private const val VISIT_RETRY_MS = 10_000L

internal data class VisitedThread(val environmentId: String, val threadId: String)

/** What to tell the server. [opened] ends Mark unread; a thread that is only on screen leaves it alone. */
internal data class ThreadVisit(val thread: VisitedThread, val opened: Boolean, val serverRecordsTime: Boolean)

/**
 * Tells the server when the user looks at a thread: when they choose it, then every few minutes while
 * it shows. Coming back to the app is a look, not a choice, so it leaves Mark unread alone.
 */
internal class ThreadVisits(
    private val scope: CoroutineScope,
    /** Whether the server records visits at its own time and keeps marks. Null until its list is current. */
    private val server: (environmentId: String) -> Flow<Boolean?>,
    private val isMarkedUnread: suspend (VisitedThread) -> Boolean,
    private val send: suspend (ThreadVisit) -> Unit,
) {
    private var chosen: VisitedThread? = null
    private var shown: VisitedThread? = null
    private var job: Job? = null

    /** The user chose this thread, which may already be on screen. */
    @Synchronized
    fun open(thread: VisitedThread) {
        chosen = thread
        if (shown == thread) show(thread)
    }

    @Synchronized
    fun show(thread: VisitedThread?) {
        shown = thread
        job?.cancel()
        if (thread == null) return
        val opened = chosen == thread
        if (opened) chosen = null
        job = scope.launch { report(thread, opened) }
    }

    private suspend fun report(thread: VisitedThread, chosen: Boolean) {
        val server = server(thread.environmentId)
        // Sent now or never. After reconnecting, the user may have marked the thread elsewhere.
        var opened = chosen && server.first() != null
        while (true) {
            val recordsTime = server.filterNotNull().first()
            val sent = try {
                // Older servers take every visit for an open, so they get one each time the thread shows.
                if (opened || !recordsTime || !isMarkedUnread(thread)) {
                    send(ThreadVisit(thread, opened || !recordsTime, recordsTime))
                }
                true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
            opened = false
            if (sent && !recordsTime) return
            delay(if (sent) VISIT_REPEAT_MS else VISIT_RETRY_MS)
        }
    }
}
