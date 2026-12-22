package codes.t3.android.protocol

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** A message a reply suggests sending to another thread, as the server read it from that reply. */
@Serializable
internal data class SuggestedMessage(
    val id: String,
    val label: String?,
    val text: String,
    val hiddenCharacters: Int,
    val threadId: String,
    val title: String?,
    /** Why the server would refuse it. */
    val problem: String?,
    val sent: SentSuggestion?,
) {
    /** Whether a later read can no longer differ. */
    val isFinal get() = when {
        sent != null -> sent.state != "waiting"
        else -> problem != null && problem != "archived" && problem != "moved"
    }
}

@Serializable
internal data class SentSuggestion(val text: String, val at: String, val state: String)

/** [refused] is one of the server's problem codes or its own sentence. */
internal data class SuggestedMessageResult(val sent: SentSuggestion? = null, val refused: String? = null)

internal fun parseSuggestedMessageResult(result: JsonElement): SuggestedMessageResult {
    val sent = result.jsonObject["sent"]
    if (sent != null) return SuggestedMessageResult(sent = T3AuthClient.DefaultJson.decodeFromJsonElement(sent))
    val refused = result.jsonObject.getValue("refused")
    return SuggestedMessageResult(
        refused = (refused as? JsonPrimitive ?: refused.jsonObject.getValue("message").jsonPrimitive).content,
    )
}

private val OPENING_LINE = Regex("`*t3-message(?=\\s)(?:.*\\s)?id=\"([A-Za-z0-9_-]{1,40})\".*")

/**
 * The suggestion a code block's opening line names, which is all this app reads from the block:
 * where to draw the card. What the card shows and sends comes from the server.
 */
internal fun suggestedMessageBlockId(openingLine: String): String? =
    OPENING_LINE.matchEntire(openingLine)?.groupValues?.get(1)
