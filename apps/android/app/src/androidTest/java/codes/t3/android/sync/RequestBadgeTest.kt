package codes.t3.android.sync

import androidx.room.Room
import androidx.test.platform.app.InstrumentationRegistry
import codes.t3.android.data.T3Database
import codes.t3.android.protocol.T3AuthClient
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RequestBadgeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val db = Room.inMemoryDatabaseBuilder(context, T3Database::class.java).build()
    private val session = EnvironmentSyncSession(
        "env", db, { error("No network") }, T3AuthClient({ _, _ -> error("No network") }),
        T3Notifier(context), { false }, { null to null }, {},
    )
    private val question = """{"id":"A","kind":"user_input","status":"pending"}"""

    @After
    fun close() {
        session.stop()
        db.close()
    }

    private fun json(raw: String) = Json.parseToJsonElement(raw).jsonObject

    private suspend fun home() = db.threads().observeList().first().single()

    private suspend fun shell(summary: String = "null") = session.applyShellItem(json("""
        {"kind":"thread.updated","sequence":12,"thread":{"id":"thread","pendingRuntimeRequest":$summary}}
    """))

    private suspend fun event(id: String, status: String, sequence: Int) {
        session.handleThreadStreamItem("thread", json("""
            {"kind":"event","sequence":$sequence,"event":{"type":"runtime-request.updated",
             "payload":{"id":"$id","kind":"user_input","status":"$status"}}}
        """))
    }

    private fun snapshot(
        requests: String = "[]",
        fields: String = """"snapshotSequence":22,"historyCursor":null,"hasMoreHistory":false""",
        id: String = "thread",
    ) = json("""{"kind":"snapshot",$fields,"projection":{"thread":{"id":"$id"},"runtimeRequests":$requests}}""")

    private fun family(summary: String = "null", id: String = "thread") = json("""
        {"snapshotSequence":23,"threads":[{"id":"$id","pendingRuntimeRequest":$summary}]}
    """)

    private suspend fun checkBadge(detail: JsonObject = snapshot(), list: JsonObject = family()) =
        db.refreshRequestBadge("env", "thread", { detail }, { list })

    @Test
    fun eitherSourceShowsTheBadgeAndALateQuestionSurvivesAnAnswer() = runBlocking {
        shell()
        event("A", "pending", 10)
        event("A", "resolved", 15)
        assertFalse(home().hasPendingRequest)
        event("B", "pending", 12)
        assertTrue(home().hasPendingRequest)
        assertEquals("user_input", home().pendingRequestKind)
        assertEquals(listOf("thread"), db.threads().getBadgedThreadIds("env"))
        assertTrue(db.threads().getBadgedThreadIds("other").isEmpty())
    }

    @Test
    fun staleListBadgeClearsOnlyWhenBothLiveReadsAgree() = runBlocking {
        shell(question)
        assertTrue(home().hasPendingRequest)
        checkBadge()
        assertFalse(home().hasPendingRequest)

        shell(question)
        shell()
        assertTrue(home().hasPendingRequest)
        checkBadge(list = family("""{"id":"link","kind":"user_input","userOnly":true}"""))
        assertEquals("link", db.threads().getById("env", "thread")?.pendingRequestId)
        assertTrue(home().hasPendingRequest)
        checkBadge()
        assertFalse(home().hasPendingRequest)
        assertTrue(db.threads().getBadgedThreadIds("env").isEmpty())
    }

    @Test
    fun detailOnlyApprovalSurvivesAListClearAndEmptyMirror() = runBlocking {
        shell()
        val approval = """{"id":"B","kind":"command","status":"pending"}"""
        session.handleThreadStreamItem("thread", snapshot("[$approval]"))
        shell()
        session.applyShellItem(json("""
            {"kind":"snapshot","snapshot":{"snapshotSequence":29,"threads":[],"projects":[]}}
        """))
        assertEquals("command", home().pendingRequestKind)
        checkBadge(snapshot("[$approval]"))
        assertTrue(home().hasPendingRequest)
        checkBadge(snapshot(fields = """"snapshotSequence":31,"historyCursor":"more""""))
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun offlineOrIncompleteRepliesCannotClearRequestsOrCancelNotifications() = runBlocking {
        shell()
        event("A", "pending", 10)
        event("A", "resolved", 0)
        assertTrue(home().hasPendingRequest)
        for (fields in listOf(
            """"snapshotSequence":0""",
            """"snapshotSequence":0,"historyCursor":"more"""",
            """"snapshotSequence":20""",
            """"snapshotSequence":20,"historyCursor":null""",
            """"snapshotSequence":20,"historyCursor":null,"hasMoreHistory":true""",
            """"snapshotSequence":20,"historyCursor":"" """,
            """"snapshotSequence":20,"historyCursor":"more","cached":true""",
            """"snapshotSequence":20,"historyCursor":"more","offline":true""",
        )) {
            val detail = snapshot(fields = fields)
            session.handleThreadStreamItem("thread", detail)
            assertTrue(checkBadge(detail).isEmpty())
            assertTrue(fields, home().hasPendingRequest)
        }
        for (list in listOf(
            json("""{"snapshotSequence":22,"threads":[]}"""),
            json("""{"snapshotSequence":22,"cached":true,"threads":[{"id":"thread","pendingRuntimeRequest":null}]}"""),
            json("""{"snapshotSequence":0,"threads":[{"id":"thread","pendingRuntimeRequest":null}]}"""),
            json("""{"snapshotSequence":22,"threads":[{"id":"thread"}]}"""),
            family(id = "other"),
        )) {
            assertTrue(checkBadge(list = list).isEmpty())
            assertTrue(home().hasPendingRequest)
        }
        assertTrue(checkBadge(snapshot(id = "other")).isEmpty())
        assertTrue(home().hasPendingRequest)
    }

    @Test
    fun onlyAnExplicitlyResolvedRequestLosesItsNotification() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        val second = """{"id":"B","kind":"command","status":"pending"}"""
        val closed = checkBadge(snapshot("""[{"id":"A","status":"resolved"},$second]"""), family(second))
        assertEquals(setOf("A"), closed)
        assertEquals("B", db.pendingRequests().observePendingForThread("env", "thread").first().single().requestId)
        assertTrue(home().hasPendingRequest)
        assertTrue(checkBadge().isEmpty())
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun newRequestDuringReloadPreventsTheOldClear() = runBlocking {
        shell(question)
        val closed = db.refreshRequestBadge("env", "thread", { snapshot() }, {
            event("B", "pending", 24)
            family()
        })
        assertTrue(closed.isEmpty())
        assertEquals("B", db.pendingRequests().observePendingForThread("env", "thread").first().single().requestId)
        assertTrue(home().hasPendingRequest)

        db.refreshRequestBadge("env", "thread", { snapshot() }, {
            shell("""{"id":"C","kind":"command"}""")
            family()
        })
        assertEquals("C", db.threads().getById("env", "thread")?.pendingRequestId)
    }
}
