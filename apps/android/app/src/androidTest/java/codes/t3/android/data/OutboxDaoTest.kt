package codes.t3.android.data

import androidx.room.Room
import androidx.test.platform.app.InstrumentationRegistry
import codes.t3.android.protocol.UserQuestion
import codes.t3.android.sync.acceptText
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test

class OutboxDaoTest {
    @Test
    fun storedAnswerSurvivesTheClaimAndStoppingRetriesCannotRaceAnotherAttempt() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val db = Room.inMemoryDatabaseBuilder(context, T3Database::class.java).build()
        try {
            val dao = db.outbox()
            val reply = QueuedAnswer("req", 12L, listOf(UserQuestion("q", "", "Which one?")),
                JsonObject(mapOf("q" to JsonPrimitive("First"))), messageMode = true)
            val row = OutboxEntity("one", "env", "thread", "m", "First", "answer", null, null, answer = reply)
            dao.upsert(row)
            assertEquals(row, dao.getAnswers("env", "thread").single())
            assertEquals(1, dao.claim("one", "pending"))
            assertEquals(0, dao.stopRetrying("one", "sending"))
            dao.recoverInterrupted("other")
            assertEquals("sending", dao.getAnswers("env", "thread").single().status)
            dao.recoverInterrupted(envId = null)
            assertEquals(row.copy(status = "confirming"), dao.getAnswers("env", "thread").single())
            assertEquals(1, dao.claim("one", "confirming"))
            assertEquals(0, dao.stopRetrying("one", "confirming"))
            dao.finishAttempt("one", "confirming", null)
            assertEquals(1, dao.stopRetrying("one", "confirming"))
            assertEquals(0, dao.claim("one", "confirming"))
            dao.upsert(row.copy(status = "queued"))
            assertEquals(1, dao.stopRetrying("one", "queued"))
        } finally {
            db.close()
        }
    }

    @Test
    fun aReceiptKeepsThePromptVisibleUntilTheEchoAndCannotReviveACancellation() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val db = Room.inMemoryDatabaseBuilder(context, T3Database::class.java).build()
        try {
            val dao = db.outbox()
            val first = OutboxEntity("one", "env", "thread", "m", "Accepted", "start_immediately", null, null)
            dao.upsert(first)
            assertEquals(1, dao.claim("one", "pending"))
            db.acceptText(first)
            assertEquals(false, dao.hasEntries("env", "thread"))
            val items = db.threadItems()
            assertEquals("Accepted", items.getById("env", "thread", "msg:m")?.text)
            val echo = ThreadItemEntity(
                "env", "thread", "msg:m", 18, "user_message", "user", null,
                "Delivered", "run-id", false, "completed", 2, 2,
            )
            items.saveMessage(echo, "turn")
            db.acceptText(first)
            assertEquals(echo, items.getById("env", "thread", "msg:m"))

            val second = first.copy(commandId = "two", messageId = "scheduled", dispatchMode = "queue_after_active")
            dao.upsert(second.copy(status = "sending"))
            val placeholder = echo.copy(itemId = "msg:scheduled", text = "", status = "queued", ordinal = 2)
            items.upsert(placeholder)
            db.acceptText(second)
            assertEquals(placeholder.copy(text = second.text), items.getById("env", "thread", "msg:scheduled"))
            items.deleteItem("env", "thread", "msg:scheduled")
            db.acceptText(second)
            assertEquals(null, items.getById("env", "thread", "msg:scheduled"))
        } finally {
            db.close()
        }
    }

    @Test
    fun onlyUnclaimedMessagesCanBeDiscardedAndOnlyTheirOwnEchoCanConfirmThem() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val db = Room.inMemoryDatabaseBuilder(context, T3Database::class.java).build()
        try {
            val dao = db.outbox()
            val first = OutboxEntity("one", "env", "thread", "msg:one", "One", "start_immediately", null, null)
            val second = first.copy(commandId = "two", messageId = "msg:two")
            dao.upsert(first)
            dao.upsert(second)
            assertEquals(listOf(first, second), dao.getPendingForEnvironment("env"))
            assertEquals(1, dao.claim("one", "pending"))
            assertEquals(0, dao.claim("one", "pending"))
            assertEquals(0, dao.discard("one", "pending"))
            assertEquals(0, dao.discard("one", "sending"))
            assertEquals(1, dao.discard("two", "pending"))
            assertEquals(0, dao.claim("two", "pending"))

            dao.recoverInterrupted("env")
            assertEquals("confirming", dao.getPendingForEnvironment("env").single().status)
            assertEquals(0, dao.discard("one", "confirming"))
            assertEquals(1, dao.claim("one", "confirming"))
            dao.finishAttempt("one", "queued", null)
            assertEquals(0, dao.discard("one", "queued"))
            val echo = ThreadItemEntity(
                "env", "thread", "msg:msg:one", 0, "user_message", "user", null,
                "One", null, false, "queued", 1, 1,
            )
            db.threadItems().upsertAll(listOf(
                echo.copy(threadId = "other"),
                echo.copy(environmentId = "other"),
                echo.copy(type = "assistant_message", role = "assistant"),
            ))
            dao.deleteConfirmed("env")
            assertEquals("queued", dao.getPendingForEnvironment("env").single().status)
            db.threadItems().upsert(echo)
            dao.deleteConfirmed("env")
            assertEquals(emptyList<OutboxEntity>(), dao.getPendingForEnvironment("env"))
            dao.upsert(second.copy(status = "queued"))
            assertEquals(0, dao.acknowledge("other", "thread", listOf("msg:two")))
            assertEquals(0, dao.acknowledge("env", "other", listOf("msg:two")))
            assertEquals(1, dao.claim("two", "queued"))
            assertEquals(1, dao.acknowledge("env", "thread", listOf("msg:two")))
            dao.finishAttempt("two", "confirming", null)
            assertEquals(false, dao.hasEntries("env", "thread"))
        } finally {
            db.close()
        }
    }
}
