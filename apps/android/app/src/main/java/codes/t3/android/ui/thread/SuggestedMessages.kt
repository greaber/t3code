package codes.t3.android.ui.thread

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import codes.t3.android.protocol.RpcFailureException
import codes.t3.android.protocol.SentSuggestion
import codes.t3.android.protocol.SuggestedMessage
import codes.t3.android.protocol.SuggestedMessageResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal data class SuggestionActivity(
    /** The user's edit, or null while the suggestion reads as written. */
    val draft: String? = null,
    val sending: Boolean = false,
    /** This phone's own answer, until the next read has it. */
    val sent: SentSuggestion? = null,
    val refused: String? = null,
    /** A send ended without an answer, and no read since has settled whether it arrived. */
    val unconfirmed: Boolean = false,
)

/** The server answered without running the call. */
private val Exception.isDenied get() = ((this as? RpcFailureException)?.rawCause as? JsonArray).orEmpty().any {
    ((it as? JsonObject)?.get("error") as? JsonObject)?.get("_tag") == JsonPrimitive("EnvironmentAuthorizationError")
}

/** One reply's suggested messages. They outlive its row, which leaves composition when it scrolls away. */
internal class SuggestedMessages(
    private val scope: CoroutineScope,
    private val read: suspend () -> List<SuggestedMessage>,
    private val deliver: suspend (id: String, text: String) -> SuggestedMessageResult,
) {
    private var list by mutableStateOf<List<SuggestedMessage>?>(null)
    private val activities = mutableStateMapOf<String, SuggestionActivity>()

    val isFinal get() = list?.all { it.isFinal } == true

    fun find(id: String) = list?.find { it.id == id }

    fun activity(id: String) = activities[id] ?: SuggestionActivity()

    fun edit(id: String, draft: String?) = update(id) { copy(draft = draft, refused = null) }

    suspend fun refresh() {
        // A read that began before a send ended cannot settle it.
        val unconfirmed = activities.filterValues { it.unconfirmed }.keys.toList()
        list = read()
        unconfirmed.forEach { update(it) { copy(unconfirmed = false) } }
    }

    fun send(id: String, text: String) {
        if (activity(id).sending) return
        update(id) { copy(sending = true, refused = null, unconfirmed = false) }
        scope.launch {
            try {
                val result = deliver(id, text)
                update(id) {
                    copy(
                        sending = false,
                        sent = result.sent,
                        refused = result.refused,
                        // An edit another device's text won over stays, to show that they differ.
                        draft = if (result.sent == null) draft else text.takeIf { it != result.sent.text },
                    )
                }
            } catch (error: Exception) {
                ensureActive()
                val denied = error.isDenied
                update(id) {
                    copy(sending = false, refused = error.message.takeIf { denied }, unconfirmed = !denied)
                }
            }
            try {
                refresh()
            } catch (_: Exception) {
                // The card on screen reads again once the server is back.
                ensureActive()
            }
        }
    }

    private fun update(id: String, change: SuggestionActivity.() -> SuggestionActivity) {
        activities[id] = activity(id).change()
    }
}
