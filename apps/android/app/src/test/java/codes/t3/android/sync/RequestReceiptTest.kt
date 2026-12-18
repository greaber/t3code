package codes.t3.android.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RequestReceiptTest {
    @Test
    fun onlyAServerReceiptConfirmsAnAnswer() {
        assertTrue(Json.parseToJsonElement("""{"sequence":15}""").isLiveReceipt())
        for (receipt in listOf(
            """{"sequence":0,"queued":true}""",
            """{"sequence":15,"queued":true}""",
            """{"sequence":15,"cached":true}""",
            """{"sequence":15,"offline":true}""",
            """{"sequence":0}""",
            """{"sequence":null}""",
            """{}""",
        )) assertFalse(receipt, Json.parseToJsonElement(receipt).isLiveReceipt())
    }

    @Test
    fun boundedSnapshotRequiresALivePageOrExplicitEndOfHistory() {
        fun bounded(fields: String) = Json.parseToJsonElement("{$fields}").jsonObject.isBoundedSnapshot()
        assertTrue(bounded(""""snapshotSequence":22,"historyCursor":"more""""))
        assertTrue(bounded(""""snapshotSequence":22,"historyCursor":null,"hasMoreHistory":false"""))
        for (fields in listOf(
            """"snapshotSequence":0,"historyCursor":"more"""",
            """"snapshotSequence":22""",
            """"snapshotSequence":22,"historyCursor":"  """",
            """"snapshotSequence":22,"historyCursor":null""",
            """"snapshotSequence":22,"historyCursor":null,"hasMoreHistory":true""",
            """"snapshotSequence":22,"historyCursor":"more","cached":true""",
            """"snapshotSequence":22,"historyCursor":"more","hasMoreHistory":"true"""",
            """"snapshotSequence":22,"historyCursor":"more","hasMoreHistory":false""",
            """"snapshotSequence":22,"historyCursor":"more","offline":true""",
            """"snapshotSequence":22,"historyCursor":"more","queued":true""",
        )) assertFalse(fields, bounded(fields))
    }

    @Test
    fun notificationTagsSeparateIdsContainingColons() {
        val tag = requestTag("server:a", "thread", "A")
        assertNotEquals(tag, requestTag("server", "a:thread", "A"))
        assertNotEquals(tag, requestTag("server", "a", "thread:A"))
        assertNotEquals(tag, requestTag("server:a", "thread", "B"))
        assertNotEquals(requestTag("server", "a:b", "c"), requestTag("server", "a", "b:c"))
    }
}
