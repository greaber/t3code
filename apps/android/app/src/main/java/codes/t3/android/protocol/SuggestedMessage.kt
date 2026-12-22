package codes.t3.android.protocol

import java.security.MessageDigest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

// The Kotlin copy of packages/shared/src/suggestedMessages.ts. Both must derive the same id for a
// suggestion: it is what stops a second delivery from another device.
internal const val SUGGESTED_MESSAGE_LANGUAGE = "t3-message"
internal const val SUGGESTED_MESSAGE_MAX_LENGTH = 8_000
private const val ID_PREFIX = "suggested-message:"

internal data class SuggestedMessage(
    val environmentId: String,
    val threadId: String,
    /** The reply's own words for the suggestion, never the target's title. */
    val label: String?,
    val text: String,
    val hiddenCharacters: Int,
) {
    fun id(sourceMessageId: String): String {
        val key = listOf(sourceMessageId, environmentId, threadId, text.replace(Regex("[ \t\n]+"), " "))
        val digest = MessageDigest.getInstance("SHA-256").digest(key.joinToString("\n").toByteArray())
        return ID_PREFIX + digest.joinToString("") { "%02x".format(it) }
    }
}

private val TARGET = Regex("""(?:^|\s)to="t3-thread://v2/([^"/\s]+)/([^"\s]+)"""")
private val LABEL = Regex("""(?:^|\s)label="([^"]*)"""")

/** Null when the block names no thread or holds no message, so it stays an ordinary code block. */
internal fun parseSuggestedMessage(info: String, code: String): SuggestedMessage? {
    if (info.substringBefore(' ') != SUGGESTED_MESSAGE_LANGUAGE) return null
    val (environmentId, threadId) = TARGET.find(info)?.destructured ?: return null
    val (text, hiddenInText) = withoutHiddenCharacters(code)
    if (text.isEmpty()) return null
    val (label, hiddenInLabel) = withoutHiddenCharacters(LABEL.find(info)?.groupValues?.get(1).orEmpty())
    return SuggestedMessage(
        environmentId, threadId, label.ifEmpty { null }, text, hiddenInText + hiddenInLabel,
    )
}

// The same characters sanitizeLinkedPrompt removes in packages/shared/src/promptLinks.ts.
private val HIDDEN_CHARACTERS = Regex(
    "[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F-\\x9F\\xAD\\u034F\\u061C\\u115F\\u1160\\u17B4\\u17B5" +
        "\\u180B-\\u180F\\u200B\\u200C\\u200E\\u200F\\u202A-\\u202E\\u2060-\\u206F\\u3164\\uFE00-\\uFE0D" +
        "\\uFEFF\\uFFA0\\uFFF0-\\uFFFB\\x{1BCA0}-\\x{1BCA3}\\x{1D173}-\\x{1D17A}\\x{E0000}-\\x{E0FFF}]",
)
private const val JOINER = 0x200D

private fun isEmojiPart(codePoint: Int?) = codePoint != null &&
    (codePoint in 0x1F000..0x1FAFF || codePoint in 0x2190..0x2BFF || codePoint == 0xFE0F)

private fun withoutHiddenCharacters(raw: String): Pair<String, Int> {
    var hidden = 0
    val visible = HIDDEN_CHARACTERS.replace(raw.replace(Regex("\r\n?|[\u2028\u2029]"), "\n")) {
        hidden++
        ""
    }.codePoints().toArray()
    val text = buildString {
        visible.forEachIndexed { index, codePoint ->
            // A joiner belongs inside an emoji and hides anywhere else.
            if (codePoint == JOINER &&
                !(isEmojiPart(visible.getOrNull(index - 1)) && isEmojiPart(visible.getOrNull(index + 1)))
            ) hidden++ else appendCodePoint(codePoint)
        }
    }
    return text.trim() to hidden
}

/** What sending the suggestion would do, and what became of it once sent. */
internal sealed interface SuggestedMessageState {
    /** The server is too old to say, so nothing can stop a second delivery. */
    data object Unsupported : SuggestedMessageState
    data object Missing : SuggestedMessageState
    data class Known(
        val title: String,
        val blocked: String?,
        /** start, steer or queue. */
        val delivery: String,
        val commandId: String,
        val sent: Sent?,
    ) : SuggestedMessageState

    /** [text] is null once the message left the thread. */
    data class Sent(val text: String?, val state: String)
}

internal fun parseSuggestedMessageState(result: JsonElement): SuggestedMessageState {
    if (result == JsonNull) return SuggestedMessageState.Missing
    val state = result as JsonObject
    fun JsonObject.string(key: String) = (get(key) as? JsonPrimitive)?.contentOrNull
    return SuggestedMessageState.Known(
        title = requireNotNull(state.string("title")),
        blocked = state.string("blocked"),
        delivery = requireNotNull(state.string("delivery")),
        commandId = requireNotNull(state.string("commandId")),
        sent = (state["sent"] as? JsonObject)?.let {
            SuggestedMessageState.Sent(it.string("text"), requireNotNull(it.string("state")))
        },
    )
}

/**
 * The command id for trying a refused message again, or null for an ordinary message. The server
 * numbers the attempts of a suggestion, and its message id must not change with them.
 */
internal fun nextSuggestedCommandId(messageId: String, commandId: String): String? {
    if (!messageId.startsWith(ID_PREFIX)) return null
    val attempt = commandId.removePrefix("$messageId:").toIntOrNull() ?: return null
    return "$messageId:${attempt + 1}"
}
