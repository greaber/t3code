package codes.t3.android.sync

import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.RequestSummary
import codes.t3.android.protocol.T3ProtocolParser
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RequestSyncTest {
    private val question = PendingRequestEntity(
        "env", "thread", "req", "user_input", "Question", null, null,
        """{"questions":[{"id":"q","question":"Which?"}]}""", "pending", 1,
    )
    private val waiting = RequestSummary(10, "req", "user_input")

    private fun shell(fields: String = "") = T3ProtocolParser.parseThreadShell(
        Json.parseToJsonElement("""{"id":"thread"$fields}""").jsonObject,
    )!!

    @Test
    fun removingTheShellRequestAlsoClosesAQuestionReplayedLater() {
        val cleared = shell().mergeRequest(12, waiting)
        assertEquals(RequestSummary(12, requestShellSequence = 12, requestClearedThrough = 12), cleared)
        assertTrue(cleared.clearedThrough(12))
        assertFalse(cleared.clearedThrough(13))
        val late = question.mergeRequest(null, fromTurn = true, cleared, 11)
        assertEquals("resolved", late.status)
        assertEquals("pending", question.mergeRequest(null, fromTurn = true, cleared, 13).status)
    }

    @Test
    fun resolvedDetailsClearTheMatchingBadgeEvenIfTheShellIsBehind() {
        val answer = T3ProtocolParser.parseRuntimeRequest(Json.parseToJsonElement(
            """{"id":"req","kind":"user_input","status":"resolved","answers":{"q":"Other notes","build":["A","B"]}}""",
        ).jsonObject)!!
        val closed = question.copy(status = answer.status, payloadJson = answer.payloadJson)
            .mergeRequest(question, fromTurn = false, waiting, 12)
        assertEquals("resolved", closed.status)
        assertEquals("resolved", question.mergeRequest(closed, fromTurn = true, waiting, 13).status)
        val cleared = waiting.mergeDetails(12, pending = null, changedRequestId = closed.requestId)
        assertFalse(cleared.hasPendingRequest)
        assertEquals(null, cleared.pendingRequestId)
        assertEquals(null, cleared.pendingRequestKind)
        val old = shell(""","pendingRuntimeRequest":{"id":"req","kind":"user_input"}""")
        assertEquals(cleared.copy(requestShellSequence = 11), old.mergeRequest(11, cleared))
    }

    @Test
    fun aCurrentSnapshotRepairsACachedBadgeWithoutAResolutionEvent() {
        val stale = RequestSummary(0, "req", "user_input")
        val cleared = RequestSummary(20, requestClearedThrough = 20)
        assertEquals(cleared, stale.mergeDetails(20, pending = null))
        assertEquals(cleared.copy(requestShellSequence = 20), shell(""","pendingRuntimeRequest":null""").mergeRequest(20, stale))
        assertEquals(waiting, waiting.mergeDetails(9, pending = null))
        val link = shell(""","pendingRuntimeRequest":{"id":"link","kind":"user_input","userOnly":true}""")
            .mergeRequest(11, waiting)
        assertTrue(link.mergeDetails(12, pending = null).hasPendingRequest)
        assertFalse(shell().mergeRequest(13, link).hasPendingRequest)
    }

    @Test
    fun answeringOneRequestKeepsAnOutstandingApproval() {
        val approval = question.copy(requestId = "other", kind = "command")
        val next = waiting.mergeDetails(11, approval, changedRequestId = "req")
        assertEquals(RequestSummary(11, "other", "command"), next)
        assertEquals(next, next.mergeDetails(12, pending = null, changedRequestId = "req"))
    }

    @Test
    fun shellOnlyCardsSurviveEmptyDetailsInEitherArrivalOrderUntilTheShellClears() {
        val empty = shell().mergeRequest(5, null)
        for (fields in listOf(
            """{"id":"turn-item:secret-request:t:k","kind":"user_input"}""",
            """{"id":"turn-item:link-request:t:k","kind":"user_input"}""",
            """{"id":"opaque","kind":"user_input","userOnly":true}""",
        )) {
            val card = shell(""","pendingRuntimeRequest":$fields""")
            val newerApproval = empty.mergeDetails(20, question.copy(kind = "command"))
            assertEquals("command", card.mergeRequest(10, newerApproval).pendingRequestKind)
            for (event in listOf(null, "unrelated")) {
                val before = card.mergeRequest(10, empty.mergeDetails(20, null, event))
                val after = card.mergeRequest(10, empty).mergeDetails(20, null, event)
                for (result in listOf(before, after)) {
                    assertTrue(fields, result.pendingRequestUserOnly)
                    assertEquals(card.pendingRequestId, result.pendingRequestId)
                    val cleared = shell().mergeRequest(11, result)
                    assertFalse(cleared.hasPendingRequest)
                    assertFalse(card.mergeRequest(10, cleared).hasPendingRequest)
                }
            }
        }
        val explicit = shell(""","pendingRuntimeRequest":{"id":"turn-item:link-request:x","kind":"user_input","userOnly":false}""")
        assertFalse(explicit.pendingRequestUserOnly)
    }

    @Test
    fun clearingOneQuestionThenShowingAnotherStillBlocksOlderEventsAndSnapshots() {
        val cleared = shell().mergeRequest(12, waiting)
        val next = shell(""","pendingRuntimeRequest":{"id":"other","kind":"user_input"}""")
            .mergeRequest(14, cleared)
        assertTrue(next.clearedThrough(11))
        assertEquals("resolved", question.mergeRequest(null, fromTurn = false, next, 11).status)
        assertEquals("other", next.mergeDetails(11, question).pendingRequestId)
        assertFalse(next.clearedThrough(13))
    }

    @Test
    fun aNewApprovalTakesPriorityWithoutWaitingForTheNextShellUpdate() {
        val approval = question.copy(requestId = "other", kind = "command")
        val promoted = waiting.mergeDetails(11, approval, changedRequestId = approval.requestId)
        assertEquals(approval.requestId, promoted.pendingRequestId)
        assertEquals(promoted, promoted.mergeDetails(12, question, changedRequestId = question.requestId))
    }

    @Test
    fun aReplayedRuntimeEventKeepsTheQuestionClosedAndPreservesDismissCapability() {
        val runtime = question.copy(payloadJson = """{"responseCapability":{"type":"message"}}""")
        val merged = runtime.mergeRequest(question, fromTurn = false, waiting, 11)
        assertTrue(T3ProtocolParser.canDismissQuestion(merged.payloadJson))
        val closed = merged.copy(status = "resolved")
        val replay = runtime.mergeRequest(closed, fromTurn = false, waiting, 12)
        assertEquals("resolved", replay.status)
        assertTrue(T3ProtocolParser.canDismissQuestion(replay.payloadJson))
    }
}
