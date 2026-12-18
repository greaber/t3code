package codes.t3.android.sync

import androidx.room.Room
import androidx.test.platform.app.InstrumentationRegistry
import codes.t3.android.data.EnvironmentEntity
import codes.t3.android.data.T3Database
import codes.t3.android.protocol.T3AuthClient
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class RequestRoomTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val db = Room.inMemoryDatabaseBuilder(context, T3Database::class.java).build()
    private val session = EnvironmentSyncSession(
        envId = "env",
        db = db,
        httpClientForEnv = { error("No network") },
        authClient = T3AuthClient(httpClientForUrl = { _, _ -> error("No network") }),
        notifier = T3Notifier(context),
        isNotificationsEnabled = { false },
        focusedThreadProvider = { null to null },
        onConnectionCountChanged = {},
    )

    @Before
    fun seed() = runBlocking {
        db.environments().upsert(EnvironmentEntity("env", "Test", "https://example.invalid", ""))
    }

    @After
    fun close() {
        session.stop()
        db.close()
    }

    private fun json(raw: String) = Json.parseToJsonElement(raw).jsonObject
    private fun request(id: String, status: String = "pending") =
        """{"id":"$id","kind":"user_input","status":"$status"}"""

    private suspend fun shell(sequence: Long, id: String?) {
        session.applyShellItem(json("""
            {"kind":"snapshot","snapshot":{"snapshotSequence":$sequence,"projects":[],
             "threads":[{"id":"t","pendingRuntimeRequest":${id?.let { request(it) }}}]}}
        """))
    }

    private suspend fun event(sequence: Long, id: String, status: String) {
        session.handleThreadStreamItem("t", json("""
            {"kind":"event","sequence":$sequence,
             "event":{"type":"runtime-request.updated","payload":${request(id, status)}}}
        """))
    }

    private suspend fun snapshot(sequence: Long, id: String) {
        session.handleThreadStreamItem("t", json("""
            {"kind":"snapshot","snapshotSequence":$sequence,
             "projection":{"thread":{"id":"t"},"runtimeRequests":[${request(id)}]}}
        """))
    }

    private suspend fun thread() = requireNotNull(db.threads().getById("env", "t"))
    private suspend fun pending() = db.pendingRequests().observePendingForThread("env", "t").first().map { it.requestId }

    @Test
    fun threadResolutionClearsTheHomeBadgeAndFormWithoutAnotherListUpdate() = runBlocking {
        shell(10, "a")
        event(11, "a", "pending")
        assertTrue(db.threads().observeList().first().single().hasPendingRequest)
        assertEquals(listOf("a"), pending())

        event(12, "a", "resolved")
        val home = db.threads().observeList().first().single()
        assertFalse(home.hasPendingRequest)
        assertNull(home.pendingRequestKind)
        assertNull(thread().request.pendingRequestId)
        assertTrue(pending().isEmpty())
    }

    @Test
    fun answerAndDismissReceiptsCloseTheBadgeFormAndTimelineBeforeReplay() = runBlocking {
        for ((start, status) in listOf(10L to "completed", 20L to "cancelled")) {
            val id = "question-$start"
            shell(start, id)
            session.handleThreadStreamItem("t", json("""
                {"kind":"event","sequence":${start + 1},"event":{"type":"turn-item.updated",
                 "payload":{"type":"user_input_request","id":"item-$id","requestId":"$id",
                            "status":"waiting","questions":[{"id":"q","question":"Which?"}]}}}
            """))
            assertEquals(listOf(id), pending())
            session.closeQuestion("t", id, status, sequence = start + 3)
            assertEquals(start + 1, thread().lastSyncedSequence)
            assertFalse(thread().request.hasPendingRequest)
            assertTrue(pending().isEmpty())
            assertEquals(status, db.threadItems().getById("env", "t", "item-$id")?.status)

            event(start + 2, id, "pending")
            assertTrue(pending().isEmpty())
            assertEquals(start + 2, thread().lastSyncedSequence)
        }
    }

    @Test
    fun aRestoredServerCanReplaceBothListAndDetailsAtLowerSequences() = runBlocking {
        shell(90, "old")
        event(95, "old", "resolved")
        shell(2, "restored")
        assertEquals("restored", thread().request.pendingRequestId)
        assertNull(thread().lastSyncedSequence)
        snapshot(3, "restored")
        assertEquals(listOf("restored"), pending())
        event(4, "restored", "resolved")
        assertFalse(thread().request.hasPendingRequest)
        assertTrue(pending().isEmpty())
    }

    @Test
    fun aNewQuestionDoesNotReopenAnOlderQuestionOnSnapshotOrEventReplay() = runBlocking {
        shell(10, "a")
        shell(13, null)
        shell(14, "b")
        snapshot(11, "a")
        assertTrue(pending().isEmpty())
        event(12, "a", "pending")
        assertTrue(pending().isEmpty())
        assertEquals("b", thread().request.pendingRequestId)
        snapshot(14, "b")
        assertEquals(listOf("b"), pending())
    }
}
