package codes.t3.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NavArgCodecTest {
    @Test
    fun roundTripsMcpThreadIdsWithPercentEncodedColons() {
        val threadId =
            "thread:project:mcp%3A35eeff0c-be1a-444d-873b-cd994761a5fc:cc782fb9-9b94-4ca0-b2d0-3f44214ebe6c"
        val encoded = NavArgCodec.encode(threadId)

        assertTrue(
            "Encoded token must only contain URL-safe characters so NavDeepLink Uri.decode is a no-op",
            encoded.matches(Regex("^[A-Za-z0-9_-]+$")),
        )
        assertEquals(threadId, NavArgCodec.decode(encoded))
    }

    @Test
    fun roundTripsSpecialPathsNullLiteralEmptyAndUnicode() {
        val cases = listOf(
            "",
            "null",
            "t3link:hetz",
            "/d/repos/t3code/100% done?a=1#frag",
            "b64_already_prefixed",
            "Fix 🚀 日本語",
        )
        for (value in cases) {
            val encoded = NavArgCodec.encode(value)
            assertTrue("Encoded argument must be non-empty for route matching", encoded.isNotEmpty())
            assertNotEquals("null", encoded)
            assertTrue(encoded.matches(Regex("^[A-Za-z0-9_-]+$")))
            assertEquals(value, NavArgCodec.decode(encoded))
        }
    }

    @Test
    fun decodesUnprefixedLegacyArgumentsWithoutMutation() {
        val legacy = "thread:project:mcp%3A35eeff0c-be1a-444d-873b-cd994761a5fc:cc782fb9"
        assertEquals(legacy, NavArgCodec.decode(legacy))
        assertEquals("", NavArgCodec.decode(""))
    }
}
