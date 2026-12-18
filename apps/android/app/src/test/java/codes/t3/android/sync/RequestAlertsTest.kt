package codes.t3.android.sync

import codes.t3.android.data.RequestSummary
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RequestAlertsTest {
    private val cancelled = mutableListOf<String>()
    private val alerts = RequestAlerts { _, id -> cancelled.add(id) }

    @Test
    fun reconnectWithOverlappingRequestsKeepsTheOriginalAlertUntilResolved() = runTest {
        val question = RequestSummary(10, "question", "user_input")
        val approval = RequestSummary(12, "approval", "command")
        alerts.postOnce("t", "question", false, { true }) {}
        assertNull(approval.clearedRequestId(question))
        alerts.reconcileDetails("t", approval, setOf("question", "approval"))
        alerts.postOnce("t", "question", false, { true }) { error("duplicate alert") }
        assertTrue(cancelled.isEmpty())

        alerts.reconcileDetails("t", approval, setOf("approval"))
        assertEquals(listOf("question"), cancelled)
        val clear = RequestSummary(14)
        alerts.clearThread("t", clear.clearedRequestId(approval))
        assertEquals(listOf("question", "approval"), cancelled)
    }

    @Test
    fun aResolutionOnlyCancelsItsOwnAlertAndDetailsCannotResolveAShellCard() = runTest {
        alerts.postOnce("t", "question", false, { true }) {}
        alerts.postOnce("t", "card", true, { true }) {}
        alerts.resolve("t", "question")
        alerts.reconcileDetails("t", RequestSummary(13, "card", "user_input", true), emptySet())
        assertEquals(listOf("question"), cancelled)
        alerts.clearThread("t", "card")
        assertEquals(listOf("question", "card"), cancelled)
    }
}
