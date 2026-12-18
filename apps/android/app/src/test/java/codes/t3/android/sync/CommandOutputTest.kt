package codes.t3.android.sync

import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3ProtocolParser
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test

class CommandOutputTest {
    private fun obj(text: String) = T3AuthClient.DefaultJson.parseToJsonElement(text).jsonObject

    private fun command(fields: String, visibility: String = "local") =
        T3ProtocolParser.parseThreadProjection(
            obj(
                """
                {
                  "thread":{"id":"thread"},
                  "visibleTurnItems":[{
                    "visibility":"$visibility","sourceThreadId":"parent","sourceItemId":"original",
                    "item":{"type":"command_execution","id":"cmd","threadId":"thread","input":"echo hello"$fields}
                  }]
                }
                """,
            ), 1,
        )!!.items.single().toEntity("env", "thread")

    @Test
    fun onlyOmittedOutputNeedsTheServer() = runBlocking {
        assertEquals("", command("").readCommandOutput { _, _ -> error("Silent command") })
        assertEquals("inline", command(""","output":"inline"""").readCommandOutput { _, _ -> error("Inline") })
        val item = command(""","outputOmitted":true""")
        val output = item.readCommandOutput { method, payload ->
            assertEquals("orchestration.getTurnItem", method)
            assertEquals(obj("""{"threadId":"thread","itemId":"cmd"}"""), payload)
            obj("""{"item":{"id":"cmd","threadId":"thread","type":"command_execution","output":"hello"}}""")
        }
        assertEquals("hello", output)
        assertEquals("", item.text)
    }

    @Test
    fun expandingAnInheritedCommandFetchesTheSourceItemAndCanRetryUnavailableOutput() = runBlocking {
        val item = command(""","outputOmitted":true""", visibility = "inherited")
        assertEquals(null, item.readCommandOutput { _, _ -> error("Server offline") })
        assertEquals(null, item.readCommandOutput { _, _ -> obj("""{"item":null}""") })
        assertEquals(null, item.readCommandOutput { _, _ ->
            obj("""{"item":{"type":"command_execution","id":"cmd","threadId":"thread","output":"wrong"}}""")
        })
        assertEquals("retried", item.readCommandOutput { _, payload ->
            assertEquals(obj("""{"threadId":"parent","itemId":"original"}"""), payload)
            obj("""{"item":{"type":"command_execution","threadId":"parent","id":"original","output":"retried"}}""")
        })
    }
}
