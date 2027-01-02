package codes.t3.android.ui.thread

import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import codes.t3.android.data.SidebarInfo
import codes.t3.android.protocol.InboxLine
import codes.t3.android.protocol.UserQuestion
import codes.t3.android.protocol.ThreadSuggestion
import codes.t3.android.sync.CommandQueuedOffline
import codes.t3.android.ui.home.Shelf
import codes.t3.android.ui.newthread.NewThreadDraft
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

@Composable
internal fun threadActions(): ThreadActions {
    val app = LocalContext.current.applicationContext
    return viewModel { ThreadActions { Toast.makeText(app, it, Toast.LENGTH_LONG).show() } }
}

internal data class ThreadKey(val environmentId: String, val threadId: String)

internal class DismissedLine(val key: ThreadKey, val line: InboxLine)

internal class SettleUndo(val key: ThreadKey, val pinned: Boolean, before: SidebarInfo, shelf: Shelf?) {
    // An ask or failure can wake a thread without clearing its future snooze timestamp.
    val sidebar = if (before.snoozedUntil != null && shelf != Shelf.Snoozed) before.copy(snoozedUntil = null) else before
}

internal class QuestionDraft(val questions: List<UserQuestion>) {
    val choices = mutableStateOf(mapOf<String, List<String>>())
    val custom = mutableStateOf(questions.mapNotNull { q -> q.initialAnswer?.let { q.id to it } }.toMap())
}

// Owned above the navigation graph. Leaving a screen must not cancel an action the user submitted.
internal class ThreadActions(private val showError: (String) -> Unit) : ViewModel() {
    private val drafts = mutableStateMapOf<ThreadKey, TextFieldValue>()
    var newThread by mutableStateOf(NewThreadDraft())
    private val sending = mutableStateMapOf<ThreadKey, Boolean>()
    private val changingSettlement = mutableStateMapOf<ThreadKey, Boolean>()
    private val queueMode = mutableStateMapOf<ThreadKey, Boolean>()
    private val responding = mutableStateMapOf<Pair<ThreadKey, String>, Boolean>()
    private val answers = mutableMapOf<Pair<ThreadKey, String>, QuestionDraft>()

    fun questionDraft(key: ThreadKey, requestId: String, questions: List<UserQuestion>): QuestionDraft =
        answers[key to requestId]?.takeIf { it.questions == questions }
            ?: QuestionDraft(questions).also { answers[key to requestId] = it }

    fun value(key: ThreadKey) = drafts[key] ?: TextFieldValue()

    fun edit(key: ThreadKey, value: TextFieldValue) {
        if (value.text.isEmpty()) drafts.remove(key) else drafts[key] = value
    }

    fun discussSuggestion(source: ThreadKey, suggestion: ThreadSuggestion, keptDraft: String): ThreadKey? {
        val watcher = suggestion.watcherThreadId?.takeUnless { it.isBlank() || it == source.threadId } ?: return null
        val target = ThreadKey(source.environmentId, watcher)
        if (value(target).text.isNotEmpty()) {
            showError(keptDraft)
        } else {
            val quote = listOfNotNull(suggestion.headline, suggestion.reason, suggestion.recommendation)
                .joinToString("\n").prependIndent("> ")
            val text = "About this suggestion for thread ${source.threadId}\n\n$quote\n\n"
            edit(target, TextFieldValue(text, TextRange(text.length)))
        }
        return target
    }

    fun retainEnvironments(ids: Set<String>) {
        drafts.keys.filterNot { it.environmentId in ids }.forEach { drafts.remove(it) }
        queueMode.keys.filterNot { it.environmentId in ids }.forEach { queueMode.remove(it) }
        answers.keys.removeAll { it.first.environmentId !in ids }
    }

    fun prefersSteer(key: ThreadKey) = queueMode[key] != true

    fun toggleDispatch(key: ThreadKey) {
        if (prefersSteer(key)) queueMode[key] = true else queueMode.remove(key)
    }

    fun isSending(key: ThreadKey) = sending[key] == true

    fun isChangingSettlement(key: ThreadKey) = key in changingSettlement
    fun isSettling(key: ThreadKey) = changingSettlement[key] == true

    // Only the last action can be undone, whichever server answers first: one snackbar shows at a time.
    private var lastUndoable = 0

    /** The line the user last took off a thread's card, while it can be brought back. */
    var dismissed by mutableStateOf<DismissedLine?>(null)
        private set

    fun dismissLine(line: DismissedLine, onDismissed: () -> Boolean = { true }, dismiss: suspend () -> Unit) {
        val action = ++lastUndoable
        perform("Could not dismiss the line.") {
            dismiss()
            if (onDismissed() && action == lastUndoable) {
                settleUndo = null
                dismissed = line
            }
        }
    }

    fun forgetDismissed(line: DismissedLine) {
        if (dismissed === line) dismissed = null
    }

    var settleUndo by mutableStateOf<SettleUndo?>(null)
        private set

    fun dismissUndo(key: ThreadKey) {
        if (settleUndo?.key == key) settleUndo = null
    }

    fun changeSettlement(
        key: ThreadKey,
        undo: SettleUndo? = null,
        onSettled: () -> Boolean = { true },
        change: suspend () -> Unit,
    ) {
        if (isChangingSettlement(key)) return
        dismissUndo(key)
        changingSettlement[key] = undo != null
        val action = if (undo == null) null else ++lastUndoable
        perform("Could not confirm the settled state change.") {
            try {
                change()
                if (undo != null && onSettled() && action == lastUndoable) {
                    dismissed = null
                    settleUndo = undo
                }
            } finally {
                changingSettlement.remove(key)
            }
        }
    }

    /** A question that closed unanswered gives the text typed into it back to the message box. */
    fun returnAnswers(key: ThreadKey, requestId: String) {
        val answer = answers.remove(key to requestId) ?: return
        val typed = answer.questions.mapNotNull { question ->
            answer.custom.value[question.id]?.takeIf { it.isNotBlank() && it != question.initialAnswer }
        }
        if (typed.isEmpty()) return
        val text = (listOf(value(key).text.trimEnd()).filter(String::isNotEmpty) + typed).joinToString("\n\n")
        edit(key, TextFieldValue(text, TextRange(text.length)))
    }

    fun send(key: ThreadKey, replacedQuestion: String? = null, enqueue: suspend (String) -> Unit) {
        val draft = drafts[key] ?: return
        if (draft.text.isBlank() || isSending(key)) return
        sending[key] = true
        perform("Could not save this message. Your draft is still here.") {
            try {
                enqueue(draft.text.trim())
                if (drafts[key]?.text == draft.text) drafts.remove(key)
                replacedQuestion?.let { returnAnswers(key, it) }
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
