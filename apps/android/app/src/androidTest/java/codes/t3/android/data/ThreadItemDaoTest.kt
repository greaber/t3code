package codes.t3.android.data

import androidx.room.Room
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class ThreadItemDaoTest {
    @Test
    fun promotedReasoningBecomesOneAssistantUpdate() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val db = Room.inMemoryDatabaseBuilder(context, T3Database::class.java).build()
        try {
            val items = db.threadItems()
            val thinking = ThreadItemEntity(
                "env", "thread", "thinking", 3, "reasoning", "assistant", "Thinking",
                "Checking the build", null, false, "completed", 1, 1,
            )
            val other = thinking.copy(itemId = "other", ordinal = 2)
            items.upsertAll(listOf(other, thinking))
            val update = thinking.copy(itemId = "msg:reply", type = "assistant_message", title = "commentary")
            items.saveMessage(update.copy(ordinal = 4, title = null, status = null), turnItemId = null)
            items.saveMessage(update, turnItemId = thinking.itemId)
            assertEquals(listOf(other, update), items.observeByThread("env", "thread").first())
        } finally {
            db.close()
        }
    }
}
