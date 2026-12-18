package codes.t3.android.sync

import androidx.room.Room
import androidx.test.platform.app.InstrumentationRegistry
import codes.t3.android.data.T3Database
import codes.t3.android.protocol.T3AuthClient
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class RequestResolutionTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val db = Room.inMemoryDatabaseBuilder(context, T3Database::class.java).build()
    private val session = EnvironmentSyncSession(
        "server", db, { error("No network") }, T3AuthClient({ _, _ -> error("No network") }),
        T3Notifier(context), { false }, { null to null }, {}, {},
    )

    @After
    fun close() {
        session.stop()
        db.close()
    }

    private fun json(raw: String) = Json.parseToJsonElement(raw).jsonObject

    private suspend fun home(request: String, kind: String = "user_input") = session.applyShellItem(json("""
        {"kind":"thread.updated","sequence":5,"thread":{"id":"a",
         "pendingRuntimeRequest":{"id":"$request","kind":"$kind","status":"pending"}}}
    """))

    private suspend fun event(sequence: Int, type: String, payload: String) {
        session.handleThreadStreamItem("a", json("""
            {"kind":"event","sequence":$sequence,"event":{"type":"$type","payload":$payload}}
        """))
    }

    private suspend fun question(id: String, sequence: Int) = event(sequence, "turn-item.updated", """
        {"type":"user_input_request","id":"turn-$id","requestId":"$id","status":"waiting",
         "questions":[{"id":"q","question":"Which option?"}]}
    """)

    @Test
    fun aConfirmedAnswerKeepsANewerQuestionAndClosesTheMatchingHistoryItem() = runBlocking {
        home("first")
        question("first", 1)
        question("next", 2)
        db.confirmRequest("server", "a", "first", "completed")
        assertEquals("next", db.threads().getById("server", "a")?.pendingRequestId)
        assertEquals("Question answered", db.threadItems().getById("server", "a", "turn-first")?.title)
        home("first")
        assertEquals("next", db.threads().getById("server", "a")?.pendingRequestId)
        home("next")
        db.confirmRequest("server", "a", "first", "completed")
        assertEquals("next", db.pendingRequests().firstPending("server", "a")?.requestId)
        db.confirmRequest("server", "a", "next", "cancelled")
        assertFalse(requireNotNull(db.threads().getById("server", "a")).hasPendingRequest)
    }

    @Test
    fun anApprovalReceiptSurvivesItsDelayedPendingEventAndSummary() = runBlocking {
        home("approve", "command")
        event(1, "turn-item.updated", """
            {"type":"approval_request","id":"item","requestId":"approve","requestKind":"command","status":"waiting"}
        """)
        db.confirmRequest("server", "a", "approve", "completed")
        event(2, "runtime-request.updated", """{"id":"approve","kind":"command","status":"pending"}""")
        home("approve", "command")
        assertNull(db.pendingRequests().firstPending("server", "a"))
        assertFalse(requireNotNull(db.threads().getById("server", "a")).hasPendingRequest)
        assertEquals("Approval resolved", db.threadItems().getById("server", "a", "item")?.title)
    }

    @Test
    fun aSnapshotInFlightWhenTheAnswerWasConfirmedCannotReopenItsQuestion() = runBlocking {
        home("first")
        question("first", 1)
        db.confirmRequest("server", "a", "first", "completed")
        session.handleThreadStreamItem("a", json("""
            {"kind":"snapshot","snapshotSequence":2,"historyCursor":null,"hasMoreHistory":false,
             "projection":{"thread":{"id":"a"},"visibleTurnItems":[{"item":{"id":"turn-first","status":"waiting",
               "requestId":"first","type":"user_input_request","questions":[{"id":"q","question":"Which option?"}]}}],
               "runtimeRequests":[{"id":"first","kind":"user_input","status":"pending"},
                 {"id":"next","kind":"user_input","status":"pending"}]}}
        """))
        assertEquals("resolved", db.pendingRequests().getById("server", "a", "first")?.status)
        assertEquals("Question answered", db.threadItems().getById("server", "a", "turn-first")?.title)
        assertEquals("next", db.pendingRequests().firstPending("server", "a")?.requestId)
    }

    @Test
    fun aResolutionOnAnotherDeviceSurvivesAnOlderSnapshot() = runBlocking {
        home("first")
        question("first", 1)
        event(4, "runtime-request.updated", """{"id":"first","kind":"user_input","status":"resolved"}""")
        session.handleThreadStreamItem("a", json("""
            {"kind":"snapshot","snapshotSequence":2,"historyCursor":null,"hasMoreHistory":false,
             "projection":{"thread":{"id":"a"},"runtimeRequests":[{"id":"first","kind":"user_input","status":"pending"}]}}
        """))
        assertNull(db.pendingRequests().firstPending("server", "a"))
        val thread = requireNotNull(db.threads().getById("server", "a"))
        assertFalse(thread.hasPendingRequest)
        assertEquals(4L, thread.lastSyncedSequence)
    }
}
