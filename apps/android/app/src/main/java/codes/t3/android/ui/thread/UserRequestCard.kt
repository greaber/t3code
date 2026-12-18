package codes.t3.android.ui.thread

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import codes.t3.android.sync.LiveUserCard
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.sync.UserCard
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

@Composable
internal fun UserRequestCard(
    key: ThreadKey,
    id: String,
    environment: String,
    ready: Boolean,
    sync: T3SyncManager,
    actions: ThreadActions,
) {
    var live by remember(key, id, ready) { mutableStateOf<LiveUserCard?>(null) }
    var failed by remember(key, id, ready) { mutableStateOf(false) }
    var attempt by remember { mutableStateOf(0) }
    LaunchedEffect(key, id, ready, attempt) {
        if (!ready) return@LaunchedEffect
        failed = false
        live = try {
            sync.readUserCard(key.environmentId, key.threadId, id)
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            null
        }
        failed = live == null
    }
    val request = live
    if (request == null) {
        if (failed) TextButton(onClick = {
            sync.reloadThread(key.environmentId, key.threadId)
            attempt++
        }) { Text("Couldn’t load request · Retry") }
        else Text(if (ready) "Loading request…" else "Waiting for a live connection to review this request.")
        return
    }

    var reviewing by remember(request) { mutableStateOf(false) }
    val card = request.card
    val submitting = actions.isResponding(key, id)
    Surface(shape = MaterialTheme.shapes.medium, color = T3Colors.Surface) {
        Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(card.label, style = MaterialTheme.typography.titleMedium)
            if (card.reason.isNotBlank()) SelectionContainer { Text(card.reason) }
            card.url?.let { SelectionContainer { Text(it, color = T3Colors.Info) } }
            if (card.isLink) {
                Text("Use the web or desktop app to link a machine. You can decline here.", color = T3Colors.Muted)
            }
            Button(onClick = { reviewing = true }, enabled = !submitting) {
                Text(when {
                    submitting -> "Sending…"
                    card.isLink -> "Decline link…"
                    else -> "Enter secret"
                })
            }
        }
    }
    if (reviewing) {
        UserRequestDialog(card, environment, onClose = { reviewing = false }) { values ->
            reviewing = false
            actions.respond(key, id, "Could not confirm your response. Check the request before trying again.") {
                val confirmed = request.answer(values)
                sync.reloadThread(key.environmentId, key.threadId)
                if (!confirmed) throw IllegalStateException()
            }
        }
    }
}

@Composable
internal fun UserRequestDialog(
    card: UserCard,
    environment: String,
    onClose: () -> Unit,
    onAnswer: (Map<String, String>?) -> Unit,
) {
    // Never use saved instance state, composer drafts or the offline outbox for these values.
    val values = remember(card) { mutableStateMapOf<String, String>() }
    AlertDialog(
        properties = DialogProperties(securePolicy = SecureFlagPolicy.SecureOn),
        onDismissRequest = onClose,
        title = { Text(if (card.isLink) "Decline this machine link?" else card.label) },
        text = {
            Column(
                Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("Server · $environment", color = T3Colors.Info, style = MaterialTheme.typography.labelLarge)
                if (card.reason.isNotBlank()) Text(card.reason)
                if (!card.isLink) Text(
                    if (card.file) "This agent’s commands can read the values from private files for 24 hours. They stay out of chat."
                    else "Stored securely and kept out of chat. The agent doesn’t see the value.",
                    color = T3Colors.Muted,
                    style = MaterialTheme.typography.bodyMedium,
                )
                for (field in card.fields) {
                    OutlinedTextField(
                        modifier = Modifier.fillMaxWidth(),
                        value = values[field.name].orEmpty(),
                        onValueChange = { values[field.name] = it },
                        label = { Text(field.label) },
                        placeholder = { field.placeholder?.let { Text(it) } },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(
                            keyboardType = if (field.masked) KeyboardType.Password else KeyboardType.Text,
                            autoCorrectEnabled = false,
                            imeAction = if (field == card.fields.last()) ImeAction.Done else ImeAction.Next,
                        ),
                        visualTransformation = if (field.masked) PasswordVisualTransformation() else VisualTransformation.None,
                    )
                }
            }
        },
        confirmButton = {
            if (card.isLink) TextButton(onClick = { onAnswer(null) }) { Text("Decline link") }
            else Button(enabled = card.complete(values), onClick = { onAnswer(values.toMap()) }) {
                Text("Save securely")
            }
        },
        dismissButton = {
            TextButton(onClick = onClose) { Text("Cancel") }
            if (!card.isLink) TextButton(onClick = { onAnswer(null) }) { Text("Decline") }
        },
    )
}
