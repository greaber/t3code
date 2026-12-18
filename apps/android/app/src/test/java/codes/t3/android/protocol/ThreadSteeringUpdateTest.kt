package codes.t3.android.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ThreadSteeringUpdateTest {
    @Test
    fun retiringTheActiveSessionDropsItsSteeringPolicy() {
        fun session(id: String, status: String) = Json.parseToJsonElement("""
            {"id":"$id","providerInstanceId":"p","status":"$status",
             "capabilities":{"turns":{"supportsActiveSteering":true}}}
        """).jsonObject
        val active = requireNotNull(ThreadSteering.fromSession(session("active", "ready")))
        for (status in listOf("stopped", "error")) {
            assertEquals(active, ThreadSteering.afterUpdate(active, session("older", status), attached = false))
            assertNull(ThreadSteering.afterUpdate(active, session("active", status), attached = false))
        }
        assertEquals("new", ThreadSteering.afterUpdate(active, session("new", "ready"), attached = true)?.sessionId)
    }
}
