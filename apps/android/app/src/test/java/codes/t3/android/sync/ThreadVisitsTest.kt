package codes.t3.android.sync

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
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
        /** Whether each visit the server heard was an open. */
        val opens = mutableListOf<Boolean>()
        val visits = ThreadVisits(scope.backgroundScope, { state }, { marked }) { visit ->
            check(!failing)
            opens += visit.opened
        }
    }

    @Test fun choosingAThreadIsOneOpenAndShowingItOrComingBackIsNot() = runTest {
        val server = Server(this)
        server.visits.open(thread)
        server.visits.show(thread)
        runCurrent()
        assertEquals(listOf(true), server.opens)
        advanceTimeBy(VISIT_REPEAT_MS + 1)
        assertEquals(listOf(true, false), server.opens)

        // The phone locks, then the user returns.
        server.visits.show(null)
        advanceTimeBy(3 * VISIT_REPEAT_MS)
        assertEquals(2, server.opens.size)
        server.visits.show(thread)
        runCurrent()
        assertEquals(listOf(true, false, false), server.opens)
        // Choosing the thread already on screen is an open again.
        server.visits.open(thread)
        runCurrent()
        assertEquals(listOf(true, false, false, true), server.opens)
    }

    @Test fun aMarkedThreadStaysQuietUntilChosen() = runTest {
        val server = Server(this)
        server.marked = true
        server.visits.show(thread)
        advanceTimeBy(2 * VISIT_REPEAT_MS)
        assertEquals(emptyList<Boolean>(), server.opens)
        server.visits.open(thread)
        runCurrent()
        assertEquals(listOf(true), server.opens)
    }

    @Test fun aMarkMadeElsewhereSurvivesAnOpenThatFailed() = runTest {
        for (connected in listOf(true, false)) {
            val server = Server(this)
            if (connected) server.failing = true else server.state.value = null
            server.visits.open(thread)
            server.visits.show(thread)
            runCurrent()

            server.marked = true
            server.failing = false
            server.state.value = true
            advanceTimeBy(VISIT_REPEAT_MS)
            assertEquals(emptyList<Boolean>(), server.opens)
            server.visits.open(thread)
            runCurrent()
            assertEquals(listOf(true), server.opens)
        }
    }

    @Test fun aThreadWhoseOpenFailedIsReportedAsOnScreen() = runTest {
        val server = Server(this)
        server.state.value = null
        server.visits.open(thread)
        server.visits.show(thread)
        advanceTimeBy(40_000)
        server.state.value = true
        runCurrent()
        assertEquals(listOf(false), server.opens)
    }

    @Test fun anOlderServerGetsOneOpenEachTimeTheThreadShows() = runTest {
        val server = Server(this)
        server.state.value = false
        server.visits.show(thread)
        advanceTimeBy(3 * VISIT_REPEAT_MS)
        assertEquals(listOf(true), server.opens)
        server.visits.show(null)
        server.visits.show(thread)
        runCurrent()
        assertEquals(listOf(true, true), server.opens)
    }
}
