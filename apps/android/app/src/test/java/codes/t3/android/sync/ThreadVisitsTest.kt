package codes.t3.android.sync

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ThreadVisitsTest {
    private val thread = VisitedThread("server", "thread")

    private class Server(scope: TestScope) {
        /** Null while disconnected, else whether the server records its own time. */
        val state = MutableStateFlow<Boolean?>(true)
        var marked = false
        var failing = false
        val opens = mutableListOf<Long?>()
        val visits = ThreadVisits(
            scope.backgroundScope, { scope.currentTime }, { state.filterNotNull().first() }, { marked },
        ) { visit ->
            check(!failing)
            opens += visit.openedAgoMs
        }
    }

    @Test fun choosingAThreadIsOneOpenAndShowingItOrComingBackIsNot() = runTest {
        val server = Server(this)
        server.visits.open(thread)
        server.visits.show(thread)
        runCurrent()
        assertEquals(listOf<Long?>(0), server.opens)
        advanceTimeBy(VISIT_REPEAT_MS + 1)
        assertEquals(listOf(0L, null), server.opens)

        // The phone locks, then the user returns.
        server.visits.show(null)
        advanceTimeBy(3 * VISIT_REPEAT_MS)
        assertEquals(2, server.opens.size)
        server.visits.show(thread)
        runCurrent()
        assertEquals(listOf(0L, null, null), server.opens)
        // Choosing the thread already on screen is an open again.
        server.visits.open(thread)
        runCurrent()
        assertEquals(listOf(0L, null, null, 0L), server.opens)
    }

    @Test fun aMarkedThreadStaysQuietUntilChosen() = runTest {
        val server = Server(this)
        server.marked = true
        server.visits.show(thread)
        advanceTimeBy(2 * VISIT_REPEAT_MS)
        assertEquals(emptyList<Long?>(), server.opens)
        server.visits.open(thread)
        runCurrent()
        assertEquals(listOf<Long?>(0), server.opens)
    }

    @Test fun anOpenWaitsForTheConnectionAndSaysHowLongAgoItWas() = runTest {
        val server = Server(this)
        server.state.value = null
        server.visits.open(thread)
        server.visits.show(thread)
        advanceTimeBy(40_000)
        assertEquals(emptyList<Long?>(), server.opens)
        server.failing = true
        server.state.value = true
        advanceTimeBy(5_000)
        server.failing = false
        advanceTimeBy(5_001)
        assertEquals(listOf<Long?>(50_000), server.opens)
    }

    @Test fun anOlderServerGetsOneOpenEachTimeTheThreadShows() = runTest {
        val server = Server(this)
        server.state.value = false
        server.visits.show(thread)
        advanceTimeBy(3 * VISIT_REPEAT_MS)
        assertEquals(listOf<Long?>(0), server.opens)
        server.visits.show(null)
        server.visits.show(thread)
        runCurrent()
        assertEquals(listOf<Long?>(0, 0), server.opens)
    }
}
