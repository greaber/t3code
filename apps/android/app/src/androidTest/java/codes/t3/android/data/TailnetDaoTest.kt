package codes.t3.android.data

import androidx.room.Room
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class TailnetDaoTest {
    @Test
    fun unchangedPollsDoNotWriteAndPartialUpdatesKeepSavedMetadata() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val db = Room.inMemoryDatabaseBuilder(context, T3Database::class.java).build()
        try {
            val dao = db.tailnets()
            val network = TailnetEntity("tn:office", "Tailnet")
            dao.upsert(network)
            assertEquals(1, dao.updateMetadata(network.id, "Office", "office.ts.net", "100.80.1.2"))
            assertEquals(0, dao.updateMetadata(network.id, "Office", "office.ts.net", "100.80.1.2"))
            assertEquals(0, dao.updateMetadata(network.id, null, null, "100.80.1.2"))
            assertEquals(1, dao.updateMetadata(network.id, null, null, "100.80.1.3"))
            assertEquals(
                network.copy(label = "Office", tailnetName = "Office", magicDnsSuffix = "office.ts.net", selfIp = "100.80.1.3"),
                dao.getById(network.id),
            )
            dao.upsert(network.copy(label = "Custom"))
            assertEquals(1, dao.updateMetadata(network.id, "Office", null, null))
            assertEquals("Custom", dao.getById(network.id)?.label)
        } finally {
            db.close()
        }
    }
}
