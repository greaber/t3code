package codes.t3.android.sync

import androidx.room.Room
import androidx.test.platform.app.InstrumentationRegistry
import codes.t3.android.data.EnvironmentEntity
import codes.t3.android.data.T3Database
import codes.t3.android.protocol.T3AuthClient
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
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
        T3Notifier(context), { false }, { null to null }, {}, {}, {},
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

    private suspend fun verifyEmptyBadge(detail: JsonObject, listSequence: Long) {
        assertEquals(setOf("a"), session.takeBadgeChecks().keys)
        assertEquals(true, db.threads().getById("server", "a")?.hasPendingRequest)
        db.refreshRequestBadge("server", "a", { detail }, {
            json("""{"snapshotSequence":$listSequence,"threads":[{"id":"a","pendingRuntimeRequest":null}]}""")
        })
    }

    @Test
    fun aColdMirrorHitWithoutAHomeRowCanShowHistoryWithoutRevivingADeletedThread() = runBlocking {
        val cached = json("""
            {"kind":"snapshot","cached":true,"snapshotSequence":22,"historyCursor":"earlier","hasMoreHistory":true,
             "projection":{"thread":{"id":"a","projectId":"project","title":"Archived conversation","archivedAt":"2026-03-03T03:00:00Z"},
               "messages":[{"id":"one","role":"assistant","text":"Mirrored text"}]}}
        """)
        session.handleThreadStreamItem("a", cached)
        val thread = db.threads().getById("server", "a")
        assertEquals("Archived conversation", thread?.title)
        assertEquals("earlier", thread?.historyCursor)
        assertEquals(22L, thread?.lastSyncedSequence)
        assertEquals("Mirrored text", db.threadItems().getById("server", "a", "msg:one")?.text)
        session.handleThreadStreamItem("b", json("""
            {"kind":"snapshot","cached":true,"snapshotSequence":23,"historyCursor":null,"hasMoreHistory":false,
             "projection":{"thread":{"id":"b","deletedAt":"2026-03-03T03:00:00Z"}}}
        """))
        assertNull(db.threads().getById("server", "b"))
    }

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
    fun upgradeRechecksOldMeshAnswersOnlyAgainstLiveDetail() = runBlocking {
        db.environments().upsert(EnvironmentEntity("server", "Mesh", "t3link://node", ""))
        home("first")
        question("first", 31)
        val requests = db.pendingRequests()
        // 0.3.10 and 0.3.11 closed the local form for a queued response, even if it never arrived.
        val first = requireNotNull(requests.getById("server", "a", "first"))
        requests.upsert(first.copy(status = "resolved"))
        val item = requireNotNull(db.threadItems().getById("server", "a", "turn-first"))
        db.threadItems().upsert(item.copy(status = "completed", title = "Question answered"))
        db.threads().updateHistoryCursor("server", "a", "older")
        val snapshot = json("""
            {"kind":"snapshot","snapshotSequence":31,"historyCursor":null,"hasMoreHistory":false,
             "projection":{"thread":{"id":"a"},"visibleTurnItems":[{"item":{"id":"turn-first","status":"waiting",
               "requestId":"first","type":"user_input_request","questions":[{"id":"q","question":"Which option?"}]}}],
               "runtimeRequests":[{"id":"first","kind":"user_input","status":"pending"}]}}
        """)

        T3Database.MIGRATION_7_8.migrate(db.openHelper.writableDatabase)
        session.handleThreadStreamItem("a", JsonObject(
            snapshot + ("cached" to JsonPrimitive(true)),
        ))
        assertNull(requests.firstPending("server", "a"))
        assertEquals(31L, db.threads().getById("server", "a")?.lastSyncedSequence)
        assertEquals(listOf("a"), requests.unverifiedThreads("server", listOf("a", "b")))
        assertEquals("older", db.threads().getById("server", "a")?.historyCursor)
        assertEquals("Question answered", db.threadItems().getById("server", "a", "turn-first")?.title)

        home("first")
        assertEquals("first", db.threads().getById("server", "a")?.pendingRequestId)
        session.handleThreadStreamItem("a", snapshot)
        assertEquals("first", requests.firstPending("server", "a")?.requestId)
        assertEquals(emptyList<String>(), requests.unverifiedThreads("server", listOf("a")))
        assertEquals("waiting", db.threadItems().getById("server", "a", "turn-first")?.status)

        db.confirmRequest("server", "a", "first", "completed")
        session.handleThreadStreamItem("a", snapshot)
        assertNull(requests.firstPending("server", "a"))
        assertFalse(requireNotNull(db.threads().getById("server", "a")).hasPendingRequest)
    }

    @Test
    fun upgradeStillRecognizesARestoredApprovalInTheSameConversation() = runBlocking {
        db.environments().upsert(EnvironmentEntity("server", "Mesh", "t3link://node", ""))
        home("first")
        question("first", 30)
        val requests = db.pendingRequests()
        val resolved = requireNotNull(requests.getById("server", "a", "first")).copy(status = "resolved")
        requests.upsert(resolved)
        event(31, "runtime-request.updated", """{"id":"approve","kind":"command","status":"resolved"}""")
        db.threads().updateHistoryCursor("server", "a", "")

        T3Database.MIGRATION_7_8.migrate(db.openHelper.writableDatabase)
        val cursor = db.threads().getById("server", "a")?.lastSyncedSequence
        session.handleThreadStreamItem("a", json("""
            {"kind":"snapshot","snapshotSequence":19,"historyCursor":null,"hasMoreHistory":false,
             "projection":{"thread":{"id":"a"},"runtimeRequests":[{"id":"approve","kind":"command","status":"pending"}]}}
        """), cursor)
        assertEquals("approve", requests.firstPending("server", "a")?.requestId)
        assertEquals("approve", db.threads().getById("server", "a")?.pendingRequestId)
    }

    @Test
    fun upgradeLeavesDirectAnswersAndMeshApprovalsAloneAndRetiresAbsentQuestions() = runBlocking {
        db.environments().upsert(EnvironmentEntity("server", "Mesh", "t3link://node", ""))
        db.environments().upsert(EnvironmentEntity("direct", "Direct", "https://example.test", ""))
        home("first")
        question("first", 31)
        val requests = db.pendingRequests()
        val resolved = requireNotNull(requests.getById("server", "a", "first")).copy(status = "resolved")
        val thread = requireNotNull(db.threads().getById("server", "a"))
        db.threads().upsert(thread.copy(environmentId = "direct"))
        db.threads().upsert(thread.copy(threadId = "b"))
        requests.upsertAll(listOf(
            resolved,
            resolved.copy(environmentId = "direct"),
            resolved.copy(threadId = "b", kind = "command_approval"),
            resolved.copy(threadId = "b", requestId = "cancelled", status = "cancelled"),
            resolved.copy(threadId = "b", requestId = "waiting", status = "pending"),
        ))

        T3Database.MIGRATION_7_8.migrate(db.openHelper.writableDatabase)
        assertEquals(31L, db.threads().getById("direct", "a")?.lastSyncedSequence)
        assertEquals(31L, db.threads().getById("server", "b")?.lastSyncedSequence)
        assertEquals("resolved", requests.getById("direct", "a", "first")?.status)
        assertEquals("resolved", requests.getById("server", "b", "first")?.status)
        assertEquals("cancelled", requests.getById("server", "b", "cancelled")?.status)
        assertEquals("waiting", requests.firstPending("server", "b")?.requestId)

        val afterUpgrade = json("""
            {"kind":"snapshot","snapshotSequence":32,"historyCursor":null,"hasMoreHistory":false,
             "projection":{"thread":{"id":"a"},"runtimeRequests":[]}}
        """)
        session.handleThreadStreamItem("a", afterUpgrade)
        assertEquals("unverified", requests.getById("server", "a", "first")?.status)
        verifyEmptyBadge(afterUpgrade, listSequence = 32)
        assertEquals("absent", requests.getById("server", "a", "first")?.status)
        assertFalse(requireNotNull(db.threads().getById("server", "a")).hasPendingRequest)
    }

    @Test
    fun aRestoredServerReplacesAnAheadCursorButNotEventsAfterSubscription() = runBlocking {
        home("first")
        question("first", 38)
        event(40, "runtime-request.updated", """{"id":"first","kind":"user_input","status":"resolved"}""")
        val restored = json("""
            {"kind":"snapshot","snapshotSequence":12,"historyCursor":null,"hasMoreHistory":false,
             "projection":{"thread":{"id":"a","title":"Restored"},"runtimeRequests":[{"id":"first","kind":"user_input","status":"pending"}]}}
        """)
        session.handleThreadStreamItem("a", restored, cursorAtSubscribe = 38)
        assertEquals(40L, db.threads().getById("server", "a")?.lastSyncedSequence)
        assertNull(db.pendingRequests().firstPending("server", "a"))
        session.handleThreadStreamItem("a", restored, cursorAtSubscribe = 40)
        assertEquals(12L, db.threads().getById("server", "a")?.lastSyncedSequence)
        assertEquals("first", db.threads().getById("server", "a")?.pendingRequestId)
        assertEquals("first", db.pendingRequests().firstPending("server", "a")?.requestId)
        event(13, "runtime-request.updated", """{"id":"first","kind":"user_input","status":"resolved"}""")
        assertNull(db.pendingRequests().firstPending("server", "a"))
        assertEquals(13L, db.threads().getById("server", "a")?.lastSyncedSequence)
    }

    @Test
    fun aBoundedSnapshotReplacesAnAgedOutQuestionButNotAUserOnlyCard() = runBlocking {
        home("first")
        question("first", 1)
        val snapshot = json("""
            {"kind":"snapshot","snapshotSequence":9,"historyCursor":"older","hasMoreHistory":true,
             "projection":{"thread":{"id":"a"},"runtimeRequests":[]}}
        """)
        session.handleThreadStreamItem("a", snapshot)
        verifyEmptyBadge(snapshot, listSequence = 9)
        assertFalse(requireNotNull(db.threads().getById("server", "a")).hasPendingRequest)
        home("first")
        assertFalse(requireNotNull(db.threads().getById("server", "a")).hasPendingRequest)
        session.applyShellItem(json("""
            {"kind":"thread.updated","sequence":10,"thread":{"id":"a",
             "pendingRuntimeRequest":{"id":"link","kind":"user_input","userOnly":true,"status":"pending"}}}
        """))
        session.handleThreadStreamItem("a", snapshot)
        assertEquals("link", db.threads().getById("server", "a")?.pendingRequestId)
    }

    @Test
    fun anOlderWindowCannotResolveANewShellQuestionInTheSameMillisecond() = runBlocking {
        db.environments().upsert(EnvironmentEntity("server", "Test", "https://example.test", ""))
        session.applyShellItem(json("""
            {"kind":"thread.updated","sequence":10,"thread":{"id":"a","updatedAt":"2026-03-03T03:00:00Z",
             "pendingRuntimeRequest":{"id":"new","kind":"user_input","status":"pending"}}}
        """))
        val earlier = json("""
            {"kind":"snapshot","snapshotSequence":9,"historyCursor":null,"hasMoreHistory":false,
             "projection":{"thread":{"id":"a","updatedAt":"2026-03-03T03:00:00Z"},"runtimeRequests":[]}}
        """)
        session.handleThreadStreamItem("a", earlier)
        assertEquals("new", db.threads().getById("server", "a")?.pendingRequestId)
        question("new", 10)
        assertEquals("pending", db.pendingRequests().getById("server", "a", "new")?.status)
    }

    @Test
    fun restoringACursorKeepsANewerHomeQuestionAndItsForm() = runBlocking {
        db.environments().upsert(EnvironmentEntity("server", "Test", "https://example.test", ""))
        home("old")
        question("old", 40)
        session.applyShellItem(json("""
            {"kind":"thread.updated","sequence":13,"thread":{"id":"a",
             "pendingRuntimeRequest":{"id":"new","kind":"user_input","status":"pending"}}}
        """))
        session.handleThreadStreamItem("a", json("""
            {"kind":"snapshot","snapshotSequence":12,"historyCursor":null,"hasMoreHistory":false,
             "projection":{"thread":{"id":"a"},"runtimeRequests":[]}}
        """), cursorAtSubscribe = 40)
        assertEquals("new", db.threads().getById("server", "a")?.pendingRequestId)
        question("new", 13)
        assertEquals("new", db.pendingRequests().firstPending("server", "a")?.requestId)
        assertEquals("new", db.threads().getById("server", "a")?.pendingRequestId)
    }

    @Test
    fun otherThreadsAdvancingTheShellDoNotKeepAnAgedOutFormOpen() = runBlocking {
        db.environments().upsert(EnvironmentEntity("server", "Test", "https://example.test", ""))
        home("old")
        question("old", 1)
        session.applyShellItem(json("""
            {"kind":"thread.updated","sequence":100,"thread":{"id":"a","updatedAt":"2026-03-03T03:00:00Z"}}
        """))
        val window = json("""
            {"kind":"snapshot","snapshotSequence":90,"historyCursor":"older","hasMoreHistory":true,
             "projection":{"thread":{"id":"a","updatedAt":"2026-03-03T03:00:00Z"},"runtimeRequests":[]}}
        """)
        session.handleThreadStreamItem("a", window, cursorAtSubscribe = 1)
        verifyEmptyBadge(window, listSequence = 100)
        assertNull(db.pendingRequests().firstPending("server", "a"))
        assertNull(db.threads().getById("server", "a")?.pendingRequestId)
    }

    @Test
    fun anInferredClosureCannotHideALaterAuthoritativeQuestion() = runBlocking {
        home("new")
        val empty = json("""
            {"kind":"snapshot","snapshotSequence":9,"historyCursor":"older","hasMoreHistory":true,
             "projection":{"thread":{"id":"a"},"runtimeRequests":[]}}
        """)
        session.handleThreadStreamItem("a", empty)
        verifyEmptyBadge(empty, listSequence = 9)
        assertEquals("absent", db.pendingRequests().getById("server", "a", "new")?.status)
        question("new", 10)
        assertEquals("new", db.pendingRequests().firstPending("server", "a")?.requestId)
        assertEquals("new", db.threads().getById("server", "a")?.pendingRequestId)
    }

    @Test
    fun queuePromotionPreservesMessagePositionUntilItsTurnArrives() = runBlocking {
        home("first")
        question("first", 1)
        event(2, "turn-item.updated", """{"id":"previous","type":"assistant_message","ordinal":80,"text":"Previous"}""")
        event(3, "run.updated", """{"id":"b","status":"queued","userMessageId":"two","ordinal":2}""")
        event(4, "message.updated", """{"id":"two","role":"user","runId":"b","text":"Follow up"}""")
        event(5, "run.updated", """{"id":"b","status":"starting","userMessageId":"two","ordinal":2}""")
        val item = requireNotNull(db.threadItems().getById("server", "a", "msg:two"))
        assertEquals(81, item.ordinal)
        assertNull(item.status)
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
