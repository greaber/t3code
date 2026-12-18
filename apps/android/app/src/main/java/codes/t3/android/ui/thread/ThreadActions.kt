package codes.t3.android.ui.thread

import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.TextFieldValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

@Composable
internal fun threadActions(): ThreadActions {
    val app = LocalContext.current.applicationContext
    return viewModel { ThreadActions { Toast.makeText(app, it, Toast.LENGTH_LONG).show() } }
}

internal data class ThreadKey(val environmentId: String, val threadId: String)

// Owned above the navigation graph. Leaving a screen must not cancel an action the user submitted.
internal class ThreadActions(private val showError: (String) -> Unit) : ViewModel() {
    private val drafts = mutableStateMapOf<ThreadKey, TextFieldValue>()
    private val sending = mutableStateMapOf<ThreadKey, Boolean>()
    private val responding = mutableStateMapOf<Pair<ThreadKey, String>, Boolean>()

    fun value(key: ThreadKey) = drafts[key] ?: TextFieldValue()

    fun edit(key: ThreadKey, value: TextFieldValue) {
        if (value.text.isEmpty()) drafts.remove(key) else drafts[key] = value
    }

    fun retainEnvironments(ids: Set<String>) {
        drafts.keys.filterNot { it.environmentId in ids }.forEach { drafts.remove(it) }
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

    fun respond(key: ThreadKey, requestId: String, action: suspend () -> Unit) {
        val request = key to requestId
        if (isResponding(key, requestId)) return
        responding[request] = true
        perform("Could not confirm your response. Check the request before trying again.") {
            try {
                action()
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
                val reason = error.takeUnless { it is CancellationException }?.message
                showError(if (reason.isNullOrBlank()) failure else "$failure $reason")
            }
        }
    }
}
