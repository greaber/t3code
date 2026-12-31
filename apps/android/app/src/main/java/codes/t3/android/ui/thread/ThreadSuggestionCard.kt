package codes.t3.android.ui.thread

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import codes.t3.android.R
import codes.t3.android.protocol.ThreadSuggestion
import codes.t3.android.protocol.SuggestionHistory
import codes.t3.android.ui.home.NeedsYou
import codes.t3.android.ui.home.Sidebar
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

private const val DRAFT_LINE_LENGTH = 44
private const val TALL_DRAFT_LINES = 10

/** Judged from the text, so the card never changes height after it is drawn. */
private val List<ThreadSuggestion.Draft>.areTall
    get() = flatMap { it.text.lines() }.sumOf { 1 + it.length / DRAFT_LINE_LENGTH } > TALL_DRAFT_LINES

/** `waitsFor` says what must come before Send. `hasDraft` is whether Edit would replace something the user wrote. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ThreadSuggestionCard(
    suggestion: ThreadSuggestion,
    enabled: Boolean,
    @StringRes waitsFor: Int?,
    hasDraft: Boolean,
    onSend: (draft: Int) -> Unit,
    onEdit: (text: String) -> Unit,
    onDismiss: () -> Unit,
    onDiscuss: (ThreadSuggestion) -> Unit,
) {
    val recommended = stringResource(R.string.suggestion_recommended)
    var replacing by remember(suggestion.id) { mutableStateOf<String?>(null) }
    // The keyboard leaves little room, and the message box needs it more.
    val maxHeight = if (WindowInsets.isImeVisible) 132.dp else 360.dp
    val scroll = rememberScrollState()
    Column(Modifier.fillMaxWidth().background(T3Colors.Surface)) {
        HorizontalDivider(color = T3Colors.Accent.copy(alpha = 0.45f))
        Row(
            Modifier.fillMaxWidth().padding(start = 14.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
                if (suggestion.watcherThreadId != null) {
                    Text(stringResource(R.string.suggestion_from_watcher), style = MaterialTheme.typography.labelSmall, color = T3Colors.Muted)
                }
                Text(suggestion.headline, style = MaterialTheme.typography.titleSmall, color = T3Colors.Foreground)
            }
            IconButton(onClick = onDismiss, enabled = enabled) {
                Icon(
                    Icons.Outlined.Close,
                    stringResource(R.string.suggestion_dismiss),
                    Modifier.size(18.dp),
                    tint = T3Colors.Muted,
                )
            }
        }
        Column(
            Modifier
                .fillMaxWidth()
                .heightIn(max = maxHeight)
                .verticalScroll(scroll)
                .padding(start = 14.dp, end = 14.dp, bottom = 10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(suggestion.reason, style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
            suggestion.recommendation?.let {
                Text(
                    buildAnnotatedString {
                        withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                            append(recommended)
                        }
                        append(" ")
                        append(it)
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = T3Colors.Foreground,
                )
            }
            suggestion.drafts.forEachIndexed { index, draft ->
                val preferred = draft.label == suggestion.recommendedDraft
                val collapses = suggestion.recommendedDraft != null && !preferred && suggestion.drafts.areTall
                // Nothing in a closed draft can be sent before the user has opened it.
                var opened by rememberSaveable(suggestion.id, index) { mutableStateOf(false) }
                var top by remember { mutableIntStateOf(0) }
                // The card scrolls at its full height, so the text would open below what shows.
                LaunchedEffect(opened) { if (opened) scroll.animateScrollTo(top) }
                Column(
                    Modifier
                        .fillMaxWidth()
                        .onGloballyPositioned { top = it.positionInParent().y.toInt() }
                        .clip(RoundedCornerShape(10.dp))
                        .border(1.dp, T3Colors.Border, RoundedCornerShape(10.dp))
                        .padding(start = 12.dp, end = 8.dp, top = 10.dp, bottom = 4.dp),
                ) {
                    if (collapses) Row(
                        Modifier
                            .fillMaxWidth()
                            .clickable(role = Role.Button) { opened = !opened }
                            .padding(bottom = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            draft.label,
                            style = MaterialTheme.typography.labelLarge,
                            color = T3Colors.Foreground,
                            modifier = Modifier.weight(1f),
                        )
                        Icon(
                            if (opened) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                            stringResource(if (opened) R.string.suggestion_close else R.string.suggestion_open),
                            tint = T3Colors.Muted,
                        )
                    }
                    if (collapses && !opened) return@Column
                    Text(draft.text, style = MaterialTheme.typography.bodyMedium, color = T3Colors.Foreground)
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        TextButton(
                            onClick = { if (hasDraft) replacing = draft.text else onEdit(draft.text) },
                            enabled = enabled,
                        ) { Text(stringResource(R.string.suggestion_edit)) }
                        val label: @Composable RowScope.() -> Unit = {
                            Text(
                                if (suggestion.drafts.size == 1) stringResource(R.string.suggestion_send)
                                else stringResource(R.string.suggestion_send_labelled, draft.label),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        val sendable = enabled && waitsFor == null
                        if (preferred || suggestion.drafts.size == 1) {
                            Button(onClick = { onSend(index) }, enabled = sendable, content = label)
                        } else {
                            OutlinedButton(onClick = { onSend(index) }, enabled = sendable, content = label)
                        }
                    }
                }
            }
        }
        if (suggestion.watcherThreadId != null) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(stringResource(R.string.suggestion_recipient), modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
                TextButton(onClick = { onDiscuss(suggestion) }) { Text(stringResource(R.string.suggestion_discuss)) }
            }
        }
        if (waitsFor != null) Text(
            stringResource(waitsFor),
            style = MaterialTheme.typography.bodySmall,
            color = T3Colors.Muted,
            textAlign = TextAlign.End,
            modifier = Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, bottom = 10.dp),
        )
    }
    replacing?.let { text ->
        AlertDialog(
            onDismissRequest = { replacing = null },
            title = { Text(stringResource(R.string.suggestion_replace_draft)) },
            confirmButton = {
                TextButton(onClick = {
                    replacing = null
                    onEdit(text)
                }) { Text(stringResource(R.string.suggestion_replace)) }
            },
            dismissButton = {
                TextButton(onClick = { replacing = null }) { Text(stringResource(R.string.suggestion_keep_draft)) }
            },
            containerColor = T3Colors.SurfaceElevated,
        )
    }
}

@Composable
internal fun SuggestionHistoryRow(history: SuggestionHistory, onDiscuss: (ThreadSuggestion) -> Unit) {
    val card = history.suggestion
    val source = if (card.watcherThreadId == null) R.string.suggestion_source else R.string.suggestion_from_watcher
    val status = when (history.outcome) {
        "message" -> R.string.suggestion_sent_here
        "dismissed" -> R.string.suggestion_dismissed
        else -> R.string.suggestion_closed
    }
    var expanded by rememberSaveable(card.id) { mutableStateOf(false) }
    Column(
        Modifier.fillMaxWidth().border(1.dp, T3Colors.Border, RoundedCornerShape(10.dp)).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text("${stringResource(source)} · ${stringResource(status)}", style = MaterialTheme.typography.labelSmall, color = T3Colors.Muted)
        Text(card.headline, style = MaterialTheme.typography.titleSmall, color = T3Colors.Foreground)
        Text(card.reason, style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
        card.recommendation?.let {
            Text("${stringResource(R.string.suggestion_recommended)} $it", style = MaterialTheme.typography.bodyMedium, color = T3Colors.Foreground)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = { expanded = !expanded }, modifier = Modifier.weight(1f)) {
                Icon(if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore, null)
                Text(stringResource(R.string.suggestion_messages))
            }
            if (card.watcherThreadId != null) {
                TextButton(onClick = { onDiscuss(card) }, modifier = Modifier.weight(1f)) {
                    Text(stringResource(R.string.suggestion_discuss))
                }
            }
        }
        if (expanded) card.drafts.forEach {
            Text(it.label, style = MaterialTheme.typography.labelMedium, color = T3Colors.Foreground)
            Text(it.text, style = MaterialTheme.typography.bodyMedium, color = T3Colors.Foreground)
        }
    }
}

/**
 * `card` shows while the open thread waits on a suggestion, so not while it is snoozed. Keeps the few
 * values it needs, so another thread's update does not redraw the open one.
 */
@Composable
internal fun NextNeedsYou(
    sidebar: StateFlow<Sidebar>,
    open: ThreadKey,
    onOpenThread: (envId: String, threadId: String) -> Unit,
    card: @Composable () -> Unit,
) {
    val needsYou by remember(sidebar, open) { sidebar.map { it.needsYou(open) }.distinctUntilChanged() }
        .collectAsStateWithLifecycle(initialValue = null)
    val (need, next) = needsYou ?: return
    if (need == NeedsYou.Need.Suggestion) card()
    NextNeedsYou(need, next?.title) { if (next != null) onOpenThread(next.key.environmentId, next.key.threadId) }
}

/** Offers the next thread once this one stops needing the user while it is open. It never opens one itself. */
@Composable
internal fun NextNeedsYou(need: NeedsYou.Need?, nextTitle: String?, onOpenNext: () -> Unit) {
    var last by rememberSaveable { mutableStateOf(need) }
    var ended by rememberSaveable { mutableStateOf<NeedsYou.Need?>(null) }
    if (last != need) {
        ended = if (need == null) last else null
        last = need
    }
    if (ended == null || nextTitle == null && ended != NeedsYou.Need.Suggestion) return
    Column(Modifier.fillMaxWidth().background(T3Colors.Surface)) {
        HorizontalDivider(color = T3Colors.Border)
        Row(
            Modifier.fillMaxWidth().padding(start = 14.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                if (nextTitle == null) stringResource(R.string.suggestion_nothing_else)
                else stringResource(R.string.suggestion_next, nextTitle),
                style = MaterialTheme.typography.labelLarge,
                color = if (nextTitle == null) T3Colors.Muted else T3Colors.Accent,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f)
                    .semantics { liveRegion = LiveRegionMode.Polite }
                    .clickable(enabled = nextTitle != null, onClick = onOpenNext)
                    .padding(vertical = 14.dp),
            )
            IconButton(onClick = { ended = null }) {
                Icon(
                    Icons.Outlined.Close,
                    stringResource(R.string.suggestion_hide_next),
                    Modifier.size(18.dp),
                    tint = T3Colors.Muted,
                )
            }
        }
    }
}
