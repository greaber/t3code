package codes.t3.android.ui.thread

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
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import codes.t3.android.R
import codes.t3.android.data.EnvironmentSummary
import codes.t3.android.data.OutboxEntity
import codes.t3.android.protocol.SUGGESTED_MESSAGE_MAX_LENGTH
import codes.t3.android.protocol.SuggestedMessage
import codes.t3.android.protocol.SuggestedMessageState
import codes.t3.android.sync.MirrorRoutes
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.components.copyToClipboard
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.flowOf

internal enum class SuggestionBlock { Writing, Incomplete, Complete }

private val rejectedStatuses = setOf("rejected", "refused", "failed")

/**
 * A message the reply suggests sending to another thread. The reply can quote other agents, so
 * everything but the label comes from this phone and the server: the thread's title, whether it
 * takes a message, and the exact text a press sends.
 */
@Composable
internal fun SuggestedMessageCard(
    message: SuggestedMessage,
    messageId: String,
    block: SuggestionBlock,
    servers: List<EnvironmentSummary>,
    routes: MirrorRoutes,
    syncManager: T3SyncManager,
    actions: ThreadActions,
    onOpenThread: (envId: String, threadId: String) -> Unit,
    onEditing: (Boolean) -> Unit,
) {
    val server = routes.destination(message.environmentId, servers)
    val db = syncManager.db
    val thread by remember(db, server?.id, message.threadId) {
        if (server == null) flowOf(null) else db.threads().observeById(server.id, message.threadId)
    }.collectAsStateWithLifecycle(initialValue = null)
    val entry by remember(db, messageId) { db.outbox().observeMessage(messageId) }
        .collectAsStateWithLifecycle(initialValue = null)
    val activity = actions.suggestion(messageId)
    var checkError by remember(messageId) { mutableStateOf<String?>(null) }

    val connected = server?.connectionState == "connected"
    if (block == SuggestionBlock.Complete && server != null && connected) {
        // The thread's own work decides what a send does, and an outbox change can settle this one.
        LaunchedEffect(
            server.id, messageId, thread?.status, thread?.activeRunId, thread?.archivedAt,
            thread?.sidebar?.sentAt, thread?.hasPendingRequest, entry?.status,
        ) {
            checkError = null
            try {
                val state = syncManager.suggestedMessage(server.id, message.threadId, messageId)
                val settled = entry == null
                actions.updateSuggestion(messageId) { copy(state = state, submitted = submitted && !settled) }
            } catch (error: Exception) {
                currentCoroutineContext().ensureActive()
                checkError = error.message.orEmpty()
            }
        }
    }

    SuggestedMessageContent(
        message = message,
        block = block,
        serverLabel = server?.label,
        showServer = servers.size > 1,
        connected = connected,
        threadTitle = thread?.title,
        activity = activity,
        entry = entry,
        checkError = checkError,
        steers = server != null && actions.prefersSteer(ThreadKey(server.id, message.threadId)),
        onOpen = { server?.let { onOpenThread(it.id, message.threadId) } },
        onDraft = { actions.updateSuggestion(messageId) { copy(draft = it) } },
        onEditing = onEditing,
        onSend = { text, commandId, dispatchMode ->
            if (server != null && !actions.suggestion(messageId).submitted) {
                actions.updateSuggestion(messageId) { copy(submitted = true, sentText = text) }
                actions.perform("Could not save this message. It is still here.") {
                    try {
                        syncManager.sendSuggestedMessage(
                            server.id, message.threadId, messageId, commandId, text, dispatchMode,
                        )
                    } catch (error: Exception) {
                        actions.updateSuggestion(messageId) { copy(submitted = false) }
                        throw error
                    }
                }
            }
        },
    )
}

@Composable
internal fun SuggestedMessageContent(
    message: SuggestedMessage,
    block: SuggestionBlock,
    serverLabel: String?,
    showServer: Boolean,
    connected: Boolean,
    threadTitle: String?,
    activity: SuggestionActivity,
    entry: OutboxEntity?,
    checkError: String?,
    steers: Boolean,
    onOpen: () -> Unit,
    onDraft: (String?) -> Unit,
    onEditing: (Boolean) -> Unit,
    onSend: (text: String, commandId: String, dispatchMode: String) -> Unit,
) {
    val context = LocalContext.current
    val known = activity.state as? SuggestedMessageState.Known
    val sent = known?.sent
    val inFlight = sent == null && if (entry == null) activity.submitted else entry.status !in rejectedStatuses
    val problem = when {
        block == SuggestionBlock.Writing -> stringResource(R.string.suggestion_writing)
        block == SuggestionBlock.Incomplete -> stringResource(R.string.suggestion_incomplete)
        serverLabel == null -> stringResource(R.string.suggestion_unknown_server)
        !connected -> stringResource(R.string.suggestion_disconnected, serverLabel)
        activity.state == SuggestedMessageState.Unsupported ->
            stringResource(R.string.suggestion_unsupported, serverLabel)
        activity.state == SuggestedMessageState.Missing -> stringResource(R.string.suggestion_missing)
        known?.blocked == "archived" -> stringResource(R.string.suggestion_archived)
        known?.blocked == "read-only" -> stringResource(R.string.suggestion_read_only)
        known?.blocked == "moved" -> stringResource(R.string.suggestion_moved)
        else -> null
    }
    val text = sent?.text ?: entry?.text?.takeIf { inFlight } ?: activity.draft ?: message.text
    val editable = sent == null && !inFlight && problem == null
    val tooLong = text.trim().length > SUGGESTED_MESSAGE_MAX_LENGTH
    val dispatchMode = when {
        known == null || known.delivery == "start" -> "steer"
        known.delivery == "steer" && steers -> "steer"
        else -> "queue_after_active"
    }
    // The server keeps the first delivery, so another device's text can stand in for this phone's.
    val written = activity.sentText ?: activity.draft?.trim()
    val differs = sent?.text != null && written != null && sent.text != written
    val title = threadTitle ?: known?.title ?: stringResource(R.string.suggestion_unknown_thread)
    val status = when {
        sent != null -> stringResource(
            when (sent.state) {
                "steered" -> R.string.suggestion_sent_steered
                "queued" -> R.string.suggestion_sent_queued
                "held" -> R.string.suggestion_sent_held
                "removed" -> R.string.suggestion_sent_removed
                else -> R.string.suggestion_sent
            },
        )
        inFlight -> stringResource(
            when (entry?.status) {
                "confirming" -> R.string.suggestion_unconfirmed
                "queued" -> R.string.suggestion_waiting_for_server
                else -> R.string.suggestion_sending
            },
        )
        problem != null -> problem
        entry != null -> stringResource(R.string.suggestion_not_sent, entry.error.orEmpty())
        checkError != null -> stringResource(R.string.suggestion_check_failed, checkError)
        tooLong -> stringResource(R.string.suggestion_too_long, SUGGESTED_MESSAGE_MAX_LENGTH)
        known == null || known.delivery == "start" -> null
        dispatchMode == "steer" -> stringResource(R.string.suggestion_steers)
        else -> stringResource(R.string.suggestion_queues)
    }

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
            modifier = if (threadTitle == null && known == null) Modifier
                else Modifier.clickable(onClickLabel = openLabel, onClick = onOpen).padding(vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(stringResource(R.string.suggestion_to), style = MaterialTheme.typography.labelMedium, color = T3Colors.Muted)
            Text(
                title,
                modifier = Modifier.weight(1f, fill = false),
                style = MaterialTheme.typography.labelMedium,
                color = if (threadTitle == null && known == null) T3Colors.Muted else T3Colors.Info,
            )
            if (showServer && serverLabel != null) {
                Text(
                    stringResource(R.string.suggestion_on_server, serverLabel),
                    style = MaterialTheme.typography.labelMedium,
                    color = T3Colors.Muted,
                )
            }
        }
        message.label?.let {
            Text(it, style = MaterialTheme.typography.titleSmall, color = T3Colors.Foreground)
        }
        if (editable && activity.draft != null) {
            // Only a press on Edit takes focus, not a card that scrolls back into view.
            val focus = remember { FocusRequester() }
            var justOpened by remember { mutableStateOf(activity.draft == message.text) }
            LaunchedEffect(Unit) {
                if (justOpened) focus.requestFocus()
                justOpened = false
            }
            // A focused field that leaves the screen, such as after Send, reports no change.
            DisposableEffect(Unit) { onDispose { onEditing(false) } }
            OutlinedTextField(
                value = activity.draft,
                onValueChange = onDraft,
                textStyle = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.fillMaxWidth().focusRequester(focus).onFocusChanged { onEditing(it.isFocused) }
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
        val statusLine: @Composable (Modifier) -> Unit = { modifier ->
            Text(
                status.orEmpty(),
                modifier = modifier,
                style = MaterialTheme.typography.bodySmall,
                color = when {
                    sent?.state == "queued" || sent?.state == "held" -> T3Colors.Warning
                    sent != null -> T3Colors.Accent
                    entry != null && !inFlight && problem == null -> T3Colors.Destructive
                    else -> T3Colors.Muted
                },
            )
        }
        if (differs) {
            Text(
                stringResource(R.string.suggestion_differs),
                style = MaterialTheme.typography.bodySmall,
                color = T3Colors.Muted,
            )
        }
        // Beside Edit and Send it would wrap every other word on a narrow phone.
        if (editable && status != null) statusLine(Modifier)
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.End),
        ) {
            if (!editable) statusLine(Modifier.weight(1f))
            IconButton(onClick = { copyToClipboard(context, "message", text) }) {
                Icon(
                    Icons.Outlined.ContentCopy,
                    stringResource(R.string.suggestion_copy),
                    tint = T3Colors.Muted,
                    modifier = Modifier.size(16.dp),
                )
            }
            if (editable) {
                TextButton(onClick = { onDraft(if (activity.draft == null) message.text else null) }) {
                    Text(stringResource(
                        if (activity.draft == null) R.string.suggestion_edit else R.string.suggestion_discard_edit,
                    ))
                }
                val sendLabel = stringResource(R.string.suggestion_send_to, title)
                Button(
                    onClick = { known?.let { onSend(text.trim(), it.commandId, dispatchMode) } },
                    enabled = known != null && text.isNotBlank() && !tooLong,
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
