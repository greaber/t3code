package codes.t3.android.protocol

import codes.t3.android.ui.components.MarkdownBlock
import codes.t3.android.ui.components.parseMarkdownBlocks
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SuggestedMessageTest {
    private val to = "to=\"t3-thread://v2/env-1/thread:a%3Ab\""

    @Test fun readsTheTargetLabelAndMessage() {
        assertEquals(
            SuggestedMessage("env-1", "thread:a%3Ab", "Stop chasing timing", "Use p50.\n\n  - keep this", 0),
            parseSuggestedMessage("t3-message $to label=\"Stop chasing timing\"", "Use p50.\n\n  - keep this\n"),
        )
    }

    @Test fun stripsAndCountsCharactersAReaderCannotSee() {
        val tag = String(Character.toChars(0xE0041))
        val coder = String(Character.toChars(0x1F469)) + "\u200D" + String(Character.toChars(0x1F4BB))
        val message = parseSuggestedMessage("t3-message $to label=\"Up\u200Bdate\"", "Ship\u202E it$tag $coder")!!
        assertEquals("Update", message.label)
        assertEquals("Ship it $coder", message.text)
        assertEquals(3, message.hiddenCharacters)
    }

    @Test fun leavesOtherBlocksAsCode() {
        for ((info, code) in listOf(
            "t3-message label=\"Hi\"" to "text",
            "t3-message to=\"t3-thread://v1/thread-1\"" to "text",
            "t3-message to=\"https://example.com/env/thread\"" to "text",
            "t3-message goto=\"t3-thread://v2/env-1/thread-1\"" to "text",
            "t3-messages $to" to "text",
            "t3-message $to" to " \n\u200B",
        )) assertNull(info, parseSuggestedMessage(info, code))
    }

    @Test fun derivesTheSameIdAsTheTypeScriptClients() {
        val message = SuggestedMessage("env-1", "thread:a%3Ab", null, "Use p50.\n\n  - keep this", 0)
        // suggestedMessages.test.ts asserts the same value.
        val id = "suggested-message:248cf1d208dd9effdcf0ce9cd1b478ceb8502d4d0ab1db5eddcea1f7409b3b96"
        assertEquals(id, message.id("message:overview"))
        assertEquals(id, message.copy(text = "Use p50. - keep this").id("message:overview"))
        assertNotEquals(id, message.id("message:next-hour"))
    }

    @Test fun onlyAClosedFenceOfItsOwnIsASuggestion() {
        fun codes(raw: String) = parseMarkdownBlocks(raw).filterIsInstance<MarkdownBlock.Code>()
        val card = "```t3-message $to\nhello\n```"
        assertEquals(listOf(MarkdownBlock.Code("t3-message $to", "hello", true)), codes("Hi\n\n$card\n\nBye"))
        assertEquals(false, codes(card.removeSuffix("\n```")).single().closed)
        assertEquals(listOf(MarkdownBlock.Code("md", card, true)), codes("````md\n$card\n````"))
    }

    @Test fun readsWhatTheServerSaysAboutASend() {
        assertEquals(SuggestedMessageState.Missing, parseSuggestedMessageState(Json.parseToJsonElement("null")))
        assertEquals(
            SuggestedMessageState.Known(
                "Build", null, "steer", "id:1", SuggestedMessageState.Sent("Hello", "queued"),
            ),
            parseSuggestedMessageState(Json.parseToJsonElement(
                """{"title":"Build","blocked":null,"delivery":"steer","commandId":"id:1",
                    "sent":{"text":"Hello","state":"queued","at":"2026-01-01T00:00:00.000Z"}}""",
            )),
        )
    }

    @Test fun letsTheServerPickTheTurnASteerJoins() {
        val command = T3Commands.messageDispatch("c", "t", "m", "Hello", "steer")
        assertEquals(JsonPrimitive("steer"), command["deliveryIntent"])
        assertEquals(JsonObject(mapOf("type" to JsonPrimitive("start_immediately"))), command["dispatchMode"])
    }
}
