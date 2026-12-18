package codes.t3.android.protocol

import codes.t3.android.data.ThreadListRow
import codes.t3.android.ui.home.needsAttention
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ApprovalTest {
    private val runtime = """{"id":"req","kind":"command","status":"pending"}"""
    private val item = """{"id":"item","type":"approval_request","requestId":"req","requestKind":"command","prompt":"Run?",
        "options":[{"decision":"decline","label":"No"},{"decision":"accept","label":"Run once","warning":"Check first"}]}"""

    @Test
    fun questionHistoryShowsOnlyTheMatchingCompletedAnswer() {
        fun history(status: String, requestId: String) = T3ProtocolParser.parseTurnItem(Json.parseToJsonElement(
            """{"id":"turn","type":"user_input_request","requestId":"q","status":"$status",
              "questions":[{"id":"first","question":"Which?","options":[{"label":"Warm start","value":"warm"}]},
                           {"id":"next","question":"Notes?"}],
              "questionAnswer":{"requestId":"$requestId","answers":{"first":["warm","Other"],"next":"Send later"}}}""",
        ).jsonObject, 1)!!.text
        assertEquals("Which?\nWarm start, Other\nNotes?\nSend later", history("completed", "q"))
        assertEquals("Which?\nNotes?", history("waiting", "q"))
        assertEquals("Which?\nNotes?", history("completed", "another"))
    }

    @Test fun restrictedChoicesSurviveSnapshotAndBothEventOrders() {
        val projection = Json.parseToJsonElement(
            """{"thread":{"id":"a"},"visibleTurnItems":[{"item":$item}],"runtimeRequests":[$runtime]}""",
        ).jsonObject
        val snapshot = T3ProtocolParser.parseThreadProjection(projection, 4)!!.requests.single()
        assertEquals("req", snapshot.requestId)
        val r = Json.parseToJsonElement(runtime).jsonObject
        val t = Json.parseToJsonElement(item).jsonObject
        for (payload in listOf(snapshot.payloadJson, T3ProtocolParser.approvalPayload(r, t), T3ProtocolParser.approvalPayload(t, r))) {
            assertEquals("item", T3ProtocolParser.requestItemId(payload))
            assertEquals(
                listOf(ParsedApprovalOption("decline", "No"), ParsedApprovalOption("accept", "Run once", "Check first")),
                T3ProtocolParser.approvalOptions(payload),
            )
        }
    }

    @Test fun waitForTheActualTurnBeforeOfferingFallbackDecisions() {
        assertTrue(T3ProtocolParser.approvalOptions(runtime).isEmpty())
        assertTrue(T3ProtocolParser.approvalOptions("""{"type":"approval_request","options":[]}""").isEmpty())
        val choices = T3ProtocolParser.approvalOptions("""{"type":"approval_request"}""")
        assertTrue(choices.any { it.decision == "acceptForSession" && "session" in it.label })
        val named = T3ProtocolParser.approvalOptions(
            """{"type":"approval_request","options":[{"decision":"acceptAlways","label":"Allow on this computer"}]}""",
        )
        assertEquals("acceptAlways", named.single().decision)
    }

    @Test fun attentionIncludesChildApprovalsAndUserOnlyRequestsUntilTheyResolve() {
        val child = ThreadListRow(
            "env", "child", "p", "Child", "waiting", null, null, true, "command", false,
            null, null, null, null, true, 1L,
        )
        assertTrue(child.needsAttention())
        assertFalse(child.copy(archivedAt = 10L).needsAttention())
        assertFalse(child.copy(pendingRequestKind = "user_input").needsAttention())
        assertTrue(child.copy(isSubagent = false, pendingRequestKind = "user_input").needsAttention())
        val shell = T3ProtocolParser.parseThreadShell(Json.parseToJsonElement(
            """{"id":"child","pendingRuntimeRequest":{"id":"card","kind":"user_input","userOnly":true}}""",
        ).jsonObject)!!
        assertEquals("user_only", shell.pendingRequestKind)
        assertTrue(child.copy(pendingRequestKind = shell.pendingRequestKind).needsAttention())
        assertFalse(child.copy(hasPendingRequest = false).needsAttention())
    }
}
