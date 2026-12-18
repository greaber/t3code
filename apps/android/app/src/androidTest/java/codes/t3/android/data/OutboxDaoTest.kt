package codes.t3.android.data

import androidx.room.Room
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class OutboxDaoTest {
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
