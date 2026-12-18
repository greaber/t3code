package codes.t3.android.sync

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UserCardTest {
    private fun parse(extra: String = "", flags: String = "") = parseUserCard(Json.parseToJsonElement("""
        {"item":{"threadId":"t","id":"card","type":"secret_request","secretStatus":"pending",
         "status":"waiting","label":"Test","reason":"For the test"$extra}$flags}
    """).jsonObject, "t", "card")

    @Test fun saveAndDeclineUseTheDedicatedMethodWithoutTheComposerOrACommandId() = runTest {
        val card = requireNotNull(parse())
        assertTrue(card.fields.single().masked)
        assertFalse(card.answer(mapOf("" to " ")) { _, _ -> error("blank") })
        for (values in listOf(mapOf("" to " example "), null)) {
            val answer = if (values == null) """{"type":"decline"}""" else """{"type":"save","secret":"example"}"""
            assertTrue(card.answer(values) { method, payload ->
                assertEquals("secrets.answerRequest", method)
                assertEquals(Json.parseToJsonElement("""{"threadId":"t","turnItemId":"card","answer":$answer}"""), payload)
                JsonNull
            })
        }
    }

    @Test fun allNamedInputsAreRequiredAndOnlyRequestedFieldsGoToTheServer() = runTest {
        val card = requireNotNull(parse(""","delivery":"file","fields":[
            {"name":"id","label":"Account","secret":false},{"name":"pin","label":"Code"}]"""))
        assertTrue(card.file)
        assertEquals(listOf(false, true), card.fields.map { it.masked })
        assertFalse(card.complete(mapOf("pin" to "example")))
        assertTrue(card.answer(mapOf("id" to "user", "pin" to " code ", "unused" to "extra")) { _, payload ->
            assertEquals(Json.parseToJsonElement("""{"type":"save","values":{"id":"user","pin":"code"}}"""), payload["answer"])
            JsonNull
        })
    }

    @Test fun staleIncompatibleAndUnconfirmedCardsDoNotAcceptInput() = runTest {
        assertNull(parse(flags = ""","cached":true"""))
        assertNull(parse(""","fields":[]"""))
        assertNull(parse(""","delivery":"other""""))
        val input = Json.parseToJsonElement("""
            {"item":{"type":"link_request","threadId":"t","id":"card","status":"waiting","linkStatus":"pending","reason":""}}
        """).jsonObject
        assertNull(parseUserCard(input, "another", "card"))
        assertNull(parseUserCard(input, "t", "old"))
        val link = requireNotNull(parseUserCard(input, "t", "card"))
        assertFalse(link.answer(mapOf("" to "abc")) { _, _ -> error("link") })
        assertTrue(link.answer(null) { tag, payload ->
            assertEquals("peerLinks.answerRequest", tag)
            assertEquals(Json.parseToJsonElement("""{"type":"decline"}"""), payload["answer"])
            JsonNull
        })
        val card = requireNotNull(parse())
        assertFalse(card.answer(null) { _, _ -> JsonObject(mapOf("queued" to JsonPrimitive(true))) })
        assertFalse(card.answer(mapOf("" to "abc")) { _, payload -> throw IllegalStateException(payload.toString()) })
    }
}
