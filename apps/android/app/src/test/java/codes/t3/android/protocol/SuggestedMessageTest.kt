package codes.t3.android.protocol

import codes.t3.android.ui.components.MarkdownBlock
import codes.t3.android.ui.components.parseMarkdownBlocks
import java.io.File
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SuggestedMessageTest {
    private fun json(text: String) = T3AuthClient.DefaultJson.parseToJsonElement(text)

    // The server parses the same messages, and only an id it returned gets a card.
    @Test fun placesACardWhereTheServersSuggestionIs() {
        val cases = json(File("../../../packages/shared/src/suggestedMessages.fixtures.json").readText()).jsonArray
        assertTrue(cases.isNotEmpty())
        for (case in cases.map { it.jsonObject }) {
            fun ids(key: String) = case.getValue(key).jsonArray.map { it.jsonPrimitive.content }
            val known = case.getValue("suggestions").jsonArray.map { it.jsonObject.getValue("id").jsonPrimitive.content }
            val placed = parseMarkdownBlocks(case.getValue("markdown").jsonPrimitive.content)
                .filterIsInstance<MarkdownBlock.Code>()
                .mapNotNull { suggestedMessageBlockId(it.language) }
                .filter { it in known }
            assertEquals(case.getValue("name").jsonPrimitive.content, ids("android"), placed)
        }
    }

    @Test fun aSuggestionHoldsShorterFencesAndLeavesOtherBlocksAlone() {
        val message = "t3-message id=\"1\" to=\"t3-thread://v2/env/thread\""
        assertEquals(
            listOf(MarkdownBlock.Code("`$message", "Run:\n```sh\nls\n```"), MarkdownBlock.Prose("Done.")),
            parseMarkdownBlocks("````$message\nRun:\n```sh\nls\n```\n````\nDone."),
        )
        assertEquals(
            listOf(MarkdownBlock.Code("sh", "ls"), MarkdownBlock.Prose("Done.")),
            parseMarkdownBlocks("```sh\nls\n```\nDone."),
        )
    }

    @Test fun readsEachAnswerToASend() {
        val sent = """{"text":"Go.","at":"2026-01-01T00:00:00.000Z","state":"waiting"}"""
        assertEquals(
            SuggestedMessageResult(sent = SentSuggestion("Go.", "2026-01-01T00:00:00.000Z", "waiting")),
            parseSuggestedMessageResult(json("""{"sent":$sent}""")),
        )
        assertEquals(
            SuggestedMessageResult(refused = "archived"),
            parseSuggestedMessageResult(json("""{"refused":"archived"}""")),
        )
        assertEquals(
            SuggestedMessageResult(refused = "Still preparing its worktree."),
            parseSuggestedMessageResult(json("""{"refused":{"message":"Still preparing its worktree."}}""")),
        )
    }

    @Test fun aForkedReplyKeepsTheMessageIdItsSuggestionsAreSentUnder() {
        val row = """{"visibility":"inherited","sourceThreadId":"parent","sourceItemId":"item","item":
            {"id":"item","type":"assistant_message","messageId":"reply","text":"Hi","streaming":false,"status":"completed"}}"""
        val item = T3ProtocolParser.parseHistoryPage(json("""{"items":[$row]}""").jsonObject).single()
        assertEquals("inherited:6:parent:item" to "reply", item.itemId to item.detailJson)
    }
}
