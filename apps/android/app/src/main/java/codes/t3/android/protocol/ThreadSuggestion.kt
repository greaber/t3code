package codes.t3.android.protocol

import kotlinx.serialization.Serializable

/** A message the user may want to send in a thread. The server checked it, so it shows and sends as stored. */
@Serializable
internal data class ThreadSuggestion(
    val id: String,
    val headline: String,
    val reason: String,
    val drafts: List<Draft>,
    val order: Long,
    val recommendation: String? = null,
    /** The label of the recommended draft, which the server lists first. */
    val recommendedDraft: String? = null,
    val watcherThreadId: String? = null,
) {
    @Serializable
    data class Draft(val label: String, val text: String)

    /** `threadSuggestionMessageId` in packages/contracts: every device uses it, so a draft arrives once. */
    fun messageId(draft: Int) = "$MESSAGE_ID_PREFIX$id:$draft"

    companion object {
        const val MESSAGE_ID_PREFIX = "suggestion:"

        fun parse(json: String?): ThreadSuggestion? = json?.let {
            runCatching { T3AuthClient.DefaultJson.decodeFromString(serializer(), it) }.getOrNull()
        }
    }
}

@Serializable
internal data class SuggestionHistory(val suggestion: ThreadSuggestion, val outcome: String) {
    companion object {
        fun parse(json: String?): SuggestionHistory? = json?.let {
            runCatching { T3AuthClient.DefaultJson.decodeFromString(serializer(), it) }.getOrNull()
        }
    }
}
