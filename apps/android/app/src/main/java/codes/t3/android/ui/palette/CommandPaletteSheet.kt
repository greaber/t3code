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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import codes.t3.android.data.EnvironmentSummary
import codes.t3.android.data.ThreadListRow
import codes.t3.android.sync.ClusterMirrorSearchHit
import codes.t3.android.sync.MirrorRoutes
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.components.formatRelativeTime
import codes.t3.android.ui.home.runtime
import codes.t3.android.ui.theme.T3Colors
import codes.t3.android.ui.thread.ResumeFromMirrorDialog
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CommandPaletteSheet(
    syncManager: T3SyncManager,
    threads: List<ThreadListRow>,
    searchableThreads: List<ThreadListRow>,
    envById: Map<String, EnvironmentSummary>,
    onOpenThread: (envId: String, threadId: String) -> Unit,
    onNewThread: () -> Unit,
    onOpenSettings: () -> Unit,
    onSyncNow: () -> Unit,
    onDismiss: () -> Unit,
) {
    var query by remember { mutableStateOf("") }
    var mirrorHits by remember { mutableStateOf<List<ClusterMirrorSearchHit>>(emptyList()) }
    var resumeHit by remember { mutableStateOf<ClusterMirrorSearchHit?>(null) }
    val routes by syncManager.mirrorRoutes.collectAsStateWithLifecycle(initialValue = MirrorRoutes())

    LaunchedEffect(query) {
        val trimmed = query.trim()
        mirrorHits = emptyList()
        if (trimmed.length < 2) return@LaunchedEffect
        delay(200L)
        val results = runCatching { syncManager.searchClusterMirror(trimmed, limit = 15) }
            .getOrDefault(emptyList())
        currentCoroutineContext().ensureActive()
        mirrorHits = results
    }

    val matchingThreads = remember(threads, searchableThreads, query, routes.activeIds) {
        val q = query.trim().lowercase()
        (if (q.isEmpty()) threads else searchableThreads).asSequence().filter {
            q.isEmpty() || it.title.lowercase().contains(q) ||
                it.threadId.lowercase().contains(q) ||
                (it.branch?.lowercase()?.contains(q) == true) ||
                (it.latestVisibleMessageText?.lowercase()?.contains(q) == true)
        }.take(if (q.isEmpty()) 15 else 25).toList()
    }

    val uniqueMirrorHits = remember(mirrorHits, matchingThreads, envById, routes) {
        val shown = matchingThreads.map { it.environmentId to it.threadId }.toSet()
        mirrorHits.mapNotNull { hit ->
            val target = routes.destination(hit, envById)
            if (target != null && (target.id to hit.threadId) in shown) null else hit to target
        }
    }

    resumeHit?.let { hit ->
        val projects by remember(syncManager) { syncManager.db.projects().observeAll() }
            .collectAsStateWithLifecycle(initialValue = emptyList())
        ResumeFromMirrorDialog(
            syncManager = syncManager,
            sourceLabel = hit.nodeLabel,
            sourceIdentifier = hit.sourceId,
            sourceThreadId = hit.threadId,
            candidates = routes.resumeTargets(envById.values, hit.sourceId),
            allProjects = projects,
            onSuccess = { target, result ->
                onDismiss()
                onOpenThread(target.id, result.threadId)
            },
            onDismiss = { resumeHit = null },
        )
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
                                text = listOfNotNull(envById[t.environmentId]?.label, t.branch, t.runtime).joinToString(" · "),
                                style = MaterialTheme.typography.labelSmall,
                                color = T3Colors.Muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Text(
                            text = formatRelativeTime(t.sidebar.activityAt ?: t.updatedAt),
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
                    items(uniqueMirrorHits, key = { (hit, _) -> "mirror:${hit.nodeId}:${hit.threadId}" }) { (hit, target) ->
                        val statusTag = when {
                            target == null -> "${hit.nodeLabel} · Resume on another machine…"
                            target.connectionState == "connected" -> target.label
                            else -> "${target.label} · offline"
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(T3Colors.SurfaceElevated)
                                .clickable {
                                    if (target == null) {
                                        resumeHit = hit
                                    } else {
                                        onDismiss()
                                        onOpenThread(target.id, hit.threadId)
                                    }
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
