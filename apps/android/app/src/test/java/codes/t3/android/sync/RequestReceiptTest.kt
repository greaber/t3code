package codes.t3.android.sync

import kotlinx.serialization.json.Json
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RequestReceiptTest {
    @Test
    fun onlyAServerReceiptConfirmsAnAnswer() {
        assertTrue(Json.parseToJsonElement("""{"sequence":15}""").isLiveReceipt())
        for (receipt in listOf(
            """{"sequence":0,"queued":true}""",
            """{"sequence":15,"queued":true}""",
            """{"sequence":0}""",
            """{"sequence":null}""",
            """{}""",
        )) assertFalse(receipt, Json.parseToJsonElement(receipt).isLiveReceipt())
    }
}
