package codes.t3.android.ui.thread

import android.text.format.DateUtils
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import codes.t3.android.R
import codes.t3.android.protocol.SentSuggestion
import codes.t3.android.protocol.SuggestedMessage
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.ui.components.copyToClipboard
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive

private const val UNFINISHED_REFRESH_MS = 30_000L

/**
 * One reply's cards by suggestion id, or null where the server knows no such suggestion. One read
 * serves them all, and repeats while one of them can still change.
 */
@Composable
internal fun suggestedMessageCards(
    messages: SuggestedMessages,
    connected: Boolean,
    serverLabel: String,
    onOpenThread: (threadId: String) -> Unit,
    onEditing: (Boolean) -> Unit,
): (id: String) -> (@Composable () -> Unit)? {
    val lifecycle = LocalLifecycleOwner.current
    LaunchedEffect(messages, connected, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (connected && !messages.isFinal) {
                try {
                    messages.refresh()
                } catch (_: Exception) {
                    currentCoroutineContext().ensureActive()
                }
                delay(UNFINISHED_REFRESH_MS)
            }
        }
    }
    return { id ->
        messages.find(id)?.let { message ->
            { SuggestedMessageCard(message, messages, connected, serverLabel, onOpenThread, onEditing) }
        }
    }
}

/** Its text, thread and state are the server's, which parsed them from the stored message. */
@Composable
private fun SuggestedMessageCard(
    message: SuggestedMessage,
    messages: SuggestedMessages,
    connected: Boolean,
    serverLabel: String,
    onOpenThread: (threadId: String) -> Unit,
    onEditing: (Boolean) -> Unit,
) {
    val context = LocalContext.current
    val activity = messages.activity(message.id)
    val sent = message.sent ?: activity.sent
    val text = sent?.text ?: activity.draft ?: message.text
    val sendable = sent == null && message.problem == null
    val title = message.title?.ifBlank { null } ?: stringResource(R.string.suggestion_unknown_thread)
    // Only a press on Edit takes focus, not a card that scrolls back into view with an edit in it.
    var justOpened by remember { mutableStateOf(false) }
    val status = when {
        sent != null -> sentStatus(sent)
        message.problem != null -> refusalText(message.problem)
        activity.sending -> stringResource(R.string.suggestion_sending)
        activity.unconfirmed -> stringResource(R.string.suggestion_unconfirmed)
        !connected -> stringResource(R.string.suggestion_disconnected, serverLabel)
        activity.refused != null -> stringResource(R.string.suggestion_not_sent, refusalText(activity.refused))
        else -> null
    }

    // Its text field and buttons take their own touches.
    DisableSelection {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(T3Colors.Surface)
                .border(1.dp, T3Colors.Border, RoundedCornerShape(12.dp))
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            val openLabel = stringResource(R.string.suggestion_open, title)
            Row(
                modifier = if (message.title == null) Modifier
                    else Modifier.clickable(onClickLabel = openLabel) { onOpenThread(message.threadId) }
                        .padding(vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    stringResource(R.string.suggestion_to),
                    style = MaterialTheme.typography.labelMedium,
                    color = T3Colors.Muted,
                )
                Text(
                    title,
                    style = MaterialTheme.typography.labelMedium,
                    color = if (message.title == null) T3Colors.Muted else T3Colors.Info,
                )
            }
            message.label?.let {
                Text(it, style = MaterialTheme.typography.titleSmall, color = T3Colors.Foreground)
            }
            if (sendable && activity.draft != null) {
                val focus = remember { FocusRequester() }
                LaunchedEffect(Unit) { if (justOpened) focus.requestFocus() }
                // A focused field that leaves the screen, such as after Send, reports no change.
                DisposableEffect(Unit) { onDispose { onEditing(false) } }
                OutlinedTextField(
                    value = activity.draft,
                    onValueChange = { messages.edit(message.id, it) },
                    enabled = !activity.sending,
                    textStyle = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.fillMaxWidth().focusRequester(focus)
                        .onFocusChanged { onEditing(it.isFocused) }
                        .semantics { contentDescription = title },
                )
            } else {
                SelectionContainer {
                    Text(text, style = MaterialTheme.typography.bodyMedium, color = T3Colors.Foreground)
                }
            }
            if (message.hiddenCharacters > 0 && sent == null) {
                Text(
                    pluralStringResource(
                        R.plurals.suggestion_hidden_characters, message.hiddenCharacters, message.hiddenCharacters,
                    ),
                    style = MaterialTheme.typography.bodySmall,
                    color = T3Colors.Warning,
                )
            }
            if (sent != null && activity.draft != null && activity.draft != sent.text) {
                Text(
                    stringResource(R.string.suggestion_differs),
                    style = MaterialTheme.typography.bodySmall,
                    color = T3Colors.Muted,
                )
            }
            val statusLine: @Composable (Modifier) -> Unit = { modifier ->
                Text(
                    status.orEmpty(),
                    modifier = modifier,
                    style = MaterialTheme.typography.bodySmall,
                    color = when {
                        sent?.state == "delivered" -> T3Colors.Accent
                        sendable && activity.refused != null && connected -> T3Colors.Destructive
                        else -> T3Colors.Muted
                    },
                )
            }
            // Beside Edit and Send it would wrap every other word on a narrow phone.
            if (sendable && status != null) statusLine(Modifier)
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.End),
            ) {
                if (!sendable) statusLine(Modifier.weight(1f))
                IconButton(onClick = { copyToClipboard(context, "message", text) }) {
                    Icon(
                        Icons.Outlined.ContentCopy,
                        stringResource(R.string.suggestion_copy),
                        tint = T3Colors.Muted,
                        modifier = Modifier.size(16.dp),
                    )
                }
                if (sendable) {
                    val editing = activity.draft != null
                    TextButton(
                        onClick = {
                            justOpened = !editing
                            messages.edit(message.id, if (editing) null else message.text)
                        },
                        enabled = !activity.sending,
                    ) {
                        Text(stringResource(if (editing) R.string.suggestion_discard_edit else R.string.suggestion_edit))
                    }
                    val sendLabel = stringResource(R.string.suggestion_send_to, title)
                    Button(
                        onClick = { messages.send(message.id, text) },
                        enabled = connected && !activity.sending && text.isNotBlank(),
                        shape = RoundedCornerShape(10.dp),
                    ) {
                        Text(
                            stringResource(R.string.suggestion_send),
                            Modifier.semantics { contentDescription = sendLabel },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun sentStatus(sent: SentSuggestion): String {
    val at = T3ProtocolParser.parseIsoToEpochMs(sent.at)
    val day = if (DateUtils.isToday(at)) 0 else DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_ALL
    return stringResource(
        when (sent.state) {
            "waiting" -> R.string.suggestion_sent_waiting
            "gone" -> R.string.suggestion_sent_gone
            else -> R.string.suggestion_sent
        },
        DateUtils.formatDateTime(LocalContext.current, at, DateUtils.FORMAT_SHOW_TIME or day),
    )
}

/** The words for one of the server's problem codes, or [reason] itself when the server wrote it out. */
@Composable
private fun refusalText(reason: String): String = when (reason) {
    "other-machine" -> stringResource(R.string.suggestion_other_machine)
    "missing" -> stringResource(R.string.suggestion_missing)
    "archived" -> stringResource(R.string.suggestion_archived)
    "moved" -> stringResource(R.string.suggestion_moved)
    "read-only" -> stringResource(R.string.suggestion_read_only)
    "command" -> stringResource(R.string.suggestion_command)
    "context-link" -> stringResource(R.string.suggestion_context_link)
    "too-long" -> stringResource(R.string.suggestion_too_long)
    else -> reason
}
