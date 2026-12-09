package codes.t3.android.ui.palette

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import codes.t3.android.sync.ClusterMirrorSearchHit
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.components.formatRelativeTime
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.delay

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CommandPaletteSheet(
    syncManager: T3SyncManager,
    onOpenThread: (envId: String, threadId: String) -> Unit,
    onNewThread: () -> Unit,
    onOpenSettings: () -> Unit,
    onSyncNow: () -> Unit,
    onDismiss: () -> Unit,
) {
    val threads by syncManager.db.threads().observeAll().collectAsState(initial = emptyList())
    val environments by syncManager.db.environments().observeAll().collectAsState(initial = emptyList())
    var query by remember { mutableStateOf("") }
    var mirrorHits by remember { mutableStateOf<List<ClusterMirrorSearchHit>>(emptyList()) }

    val envById = remember(environments) { environments.associateBy { it.id } }

    LaunchedEffect(query) {
        val trimmed = query.trim()
        if (trimmed.length < 2) {
            mirrorHits = emptyList()
            return@LaunchedEffect
        }
        delay(200L)
        mirrorHits = runCatching { syncManager.searchClusterMirror(trimmed, limit = 15) }
            .getOrDefault(emptyList())
    }

    val matchingThreads = remember(threads, query) {
        val q = query.trim().lowercase()
        if (q.isEmpty()) threads.take(15)
        else threads.filter {
            it.title.lowercase().contains(q) ||
                it.threadId.lowercase().contains(q) ||
                (it.branch?.lowercase()?.contains(q) == true) ||
                (it.latestVisibleMessageText?.lowercase()?.contains(q) == true)
        }.take(25)
    }

    val uniqueMirrorHits = remember(mirrorHits, matchingThreads) {
        val shownThreadIds = matchingThreads.map { it.threadId }.toSet()
        mirrorHits.filter { it.threadId !in shownThreadIds }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = T3Colors.Surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text("Quick Switcher", style = MaterialTheme.typography.titleMedium, color = T3Colors.Foreground)
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                placeholder = { Text("Jump to thread, branch, ID, or action…") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedBorderColor = T3Colors.Accent,
                    unfocusedBorderColor = T3Colors.Border,
                    focusedContainerColor = T3Colors.Background,
                    unfocusedContainerColor = T3Colors.Background,
                ),
            )

            // Quick commands
            if (query.isBlank()) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    QuickActionChip("New thread") { onDismiss(); onNewThread() }
                    QuickActionChip("Sync now") { onSyncNow(); onDismiss() }
                    QuickActionChip("Servers") { onDismiss(); onOpenSettings() }
                }
            }

            LazyColumn(
                modifier = Modifier.fillMaxWidth(),
                contentPadding = PaddingValues(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                items(matchingThreads, key = { "${it.environmentId}:${it.threadId}" }) { t ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(T3Colors.SurfaceElevated)
                            .clickable {
                                onDismiss()
                                onOpenThread(t.environmentId, t.threadId)
                            }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = t.title,
                                style = MaterialTheme.typography.bodyMedium,
                                color = T3Colors.Foreground,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = listOfNotNull(t.branch, t.status).joinToString(" · "),
                                style = MaterialTheme.typography.labelSmall,
                                color = T3Colors.Muted,
                                maxLines = 1,
                            )
                        }
                        Text(
                            text = formatRelativeTime(t.updatedAt),
                            style = MaterialTheme.typography.labelSmall,
                            color = T3Colors.Subtle,
                        )
                    }
                }

                if (uniqueMirrorHits.isNotEmpty()) {
                    item(key = "cluster-mirror-header") {
                        Text(
                            text = "Cluster Mirror",
                            style = MaterialTheme.typography.labelMedium,
                            color = T3Colors.Accent,
                            modifier = Modifier.padding(top = 8.dp, bottom = 2.dp),
                        )
                    }
                    items(uniqueMirrorHits, key = { "mirror:${it.nodeId}:${it.threadId}" }) { hit ->
                        val targetEnvId = "t3link:${hit.nodeId}"
                        val envState = envById[targetEnvId]?.connectionState
                        val statusTag = if (envState == "connected") hit.nodeLabel else "${hit.nodeLabel} · asleep"
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(T3Colors.SurfaceElevated)
                                .clickable {
                                    onDismiss()
                                    onOpenThread(targetEnvId, hit.threadId)
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = hit.title,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = T3Colors.Foreground,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = listOfNotNull(
                                        statusTag,
                                        hit.snippet.trim().takeIf { it.isNotEmpty() },
                                    ).joinToString(" · "),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = T3Colors.Muted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (hit.updatedUnixMs > 0L) {
                                Text(
                                    text = formatRelativeTime(hit.updatedUnixMs),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = T3Colors.Subtle,
                                )
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}

@Composable
private fun QuickActionChip(label: String, onClick: () -> Unit) {
    Text(
        text = label,
        style = MaterialTheme.typography.labelMedium,
        color = T3Colors.Accent,
        modifier = Modifier
            .clip(RoundedCornerShape(8.dp))
            .background(T3Colors.AccentSurface)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
    )
}
