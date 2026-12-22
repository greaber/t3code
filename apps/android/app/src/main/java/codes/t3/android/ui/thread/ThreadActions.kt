package codes.t3.android.ui.thread

import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.TextFieldValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import codes.t3.android.protocol.SuggestedMessageState
import codes.t3.android.protocol.UserQuestion
import codes.t3.android.sync.CommandQueuedOffline
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

@Composable
internal fun threadActions(): ThreadActions {
    val app = LocalContext.current.applicationContext
    return viewModel { ThreadActions { Toast.makeText(app, it, Toast.LENGTH_LONG).show() } }
}

internal data class ThreadKey(val environmentId: String, val threadId: String)

internal class QuestionDraft(questions: List<UserQuestion>) {
    val choices = mutableStateOf(mapOf<String, List<String>>())
    val custom = mutableStateOf(questions.mapNotNull { q -> q.initialAnswer?.let { q.id to it } }.toMap())
}

internal data class SuggestionActivity(
    /** The user's edit, or null while the suggestion reads as written. */
    val draft: String? = null,
    /** Pressed, and not yet seen in the outbox or confirmed by the server. */
    val submitted: Boolean = false,
    /** What this phone last tried to send. */
    val sentText: String? = null,
    val state: SuggestedMessageState? = null,
)

// Owned above the navigation graph. Leaving a screen must not cancel an action the user submitted.
internal class ThreadActions(private val showError: (String) -> Unit) : ViewModel() {
    private val drafts = mutableStateMapOf<ThreadKey, TextFieldValue>()
    private val sending = mutableStateMapOf<ThreadKey, Boolean>()
    private val queueMode = mutableStateMapOf<ThreadKey, Boolean>()
    private val responding = mutableStateMapOf<Pair<ThreadKey, String>, Boolean>()
    private val answers = mutableMapOf<Pair<ThreadKey, String>, QuestionDraft>()
    private val suggestions = mutableStateMapOf<String, SuggestionActivity>()

    fun questionDraft(key: ThreadKey, requestId: String, questions: List<UserQuestion>): QuestionDraft =
        answers.getOrPut(key to requestId) { QuestionDraft(questions) }

    fun value(key: ThreadKey) = drafts[key] ?: TextFieldValue()

    fun edit(key: ThreadKey, value: TextFieldValue) {
        if (value.text.isEmpty()) drafts.remove(key) else drafts[key] = value
    }

    fun retainEnvironments(ids: Set<String>) {
        drafts.keys.filterNot { it.environmentId in ids }.forEach { drafts.remove(it) }
        queueMode.keys.filterNot { it.environmentId in ids }.forEach { queueMode.remove(it) }
        answers.keys.removeAll { it.first.environmentId !in ids }
    }

    /** Kept here by message id, because its card leaves composition when it scrolls away. */
    fun suggestion(messageId: String) = suggestions[messageId] ?: SuggestionActivity()

    fun updateSuggestion(messageId: String, change: SuggestionActivity.() -> SuggestionActivity) {
        suggestions[messageId] = suggestion(messageId).change()
    }

    fun prefersSteer(key: ThreadKey) = queueMode[key] != true

    fun toggleDispatch(key: ThreadKey) {
        if (prefersSteer(key)) queueMode[key] = true else queueMode.remove(key)
    }

    fun isSending(key: ThreadKey) = sending[key] == true

    fun send(key: ThreadKey, enqueue: suspend (String) -> Unit) {
        val draft = drafts[key] ?: return
        if (draft.text.isBlank() || isSending(key)) return
        sending[key] = true
        perform("Could not save this message. Your draft is still here.") {
            try {
                enqueue(draft.text.trim())
                if (drafts[key]?.text == draft.text) drafts.remove(key)
            } finally {
                sending.remove(key)
            }
        }
    }

    fun isResponding(key: ThreadKey, requestId: String) = responding[key to requestId] == true

    fun respond(
        key: ThreadKey,
        requestId: String,
        failure: String = "Could not confirm your response. Check the request before trying again.",
        action: suspend () -> Unit,
    ) {
        val request = key to requestId
        if (isResponding(key, requestId)) return
        responding[request] = true
        perform(failure) {
            try {
                action()
                answers.remove(request)
            } finally {
                responding.remove(request)
            }
        }
    }

    fun perform(failure: String, action: suspend () -> Unit) {
        viewModelScope.launch {
            try {
                action()
            } catch (error: Exception) {
                ensureActive()
                if (error is CommandQueuedOffline) {
                    showError(error.message.orEmpty())
                    return@launch
                }
                val reason = error.takeUnless { it is CancellationException }?.message
                showError(if (reason.isNullOrBlank()) failure else "$failure $reason")
            }
        }
    }
}
