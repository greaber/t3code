package codes.t3.android.ui.home

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material.icons.outlined.Unarchive
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import codes.t3.android.data.EnvironmentSummary
import codes.t3.android.data.ProjectEntity
import codes.t3.android.data.ThreadListRow
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.thread.ThreadActions
import codes.t3.android.ui.components.copyToClipboard
import codes.t3.android.ui.components.formatRelativeTime
import codes.t3.android.ui.palette.CommandPaletteSheet
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.launch

enum class ThreadFilter(val label: String) {
    All("All"),
    Active("Unsettled"),
    Settled("Settled"),
    Attention("Attention"),
    Pinned("Pinned"),
    Archived("Archived"),
}

internal fun ThreadListRow.needsAttention(): Boolean {
    if (archivedAt != null) return false
    if (!isSubagent) return hasPendingRequest || hasActionablePlan
    // A coordinator can answer ordinary child questions without involving the user.
    return hasPendingRequest && pendingRequestKind in setOf(
        "command", "file-read", "file-change", "permission", "mcp-elicitation", "approval", "user_only",
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun HomeScreen(
    actions: ThreadActions,
    syncManager: T3SyncManager,
    onOpenThread: (envId: String, threadId: String) -> Unit,
    onOpenSettings: () -> Unit,
    onOpenNewThread: () -> Unit,
) {
    val db = syncManager.db
    val environmentsState by remember(db) { db.environments().observeSummaries() }
        .collectAsStateWithLifecycle(initialValue = null)
    val environments = environmentsState.orEmpty()
    val projects by remember(db) { db.projects().observeAll() }
        .collectAsStateWithLifecycle(initialValue = emptyList())
    val threads by remember(db) {
        db.threads().observeList().distinctUntilChanged().flowOn(Dispatchers.Default)
    }.collectAsStateWithLifecycle(initialValue = emptyList())
    val scope = rememberCoroutineScope()
    val context = LocalContext.current

    var selectedFilter by rememberSaveable { mutableStateOf(ThreadFilter.All) }
    var searchOpen by rememberSaveable { mutableStateOf(false) }
    var searchQuery by rememberSaveable { mutableStateOf("") }
    var showCommandPalette by remember { mutableStateOf(false) }
    var isRefreshing by remember { mutableStateOf(false) }
    var failedIds by remember { mutableStateOf(emptyList<String>()) }
    var checkedArchive by remember { mutableStateOf(false) }

    fun refresh() {
        if (isRefreshing) return
        isRefreshing = true
        scope.launch {
            try {
                val archive = selectedFilter == ThreadFilter.Archived
                var failures = syncManager.refresh(includeArchived = archive)
                checkedArchive = archive || selectedFilter == ThreadFilter.Archived
                if (!archive && checkedArchive) failures = syncManager.refresh(includeArchived = true)
                failedIds = failures
            } finally {
                isRefreshing = false
            }
        }
    }

    LaunchedEffect(Unit) {
        if (selectedFilter == ThreadFilter.Archived) refresh()
    }

    val projectByKey = remember(projects) {
        projects.associateBy { "${it.environmentId}:${it.projectId}" }
    }
    val envById = remember(environments) {
        environments.associateBy { it.id }
    }

    if (showCommandPalette) {
        CommandPaletteSheet(
            syncManager = syncManager,
            threads = threads,
            envById = envById,
            onOpenThread = onOpenThread,
            onNewThread = onOpenNewThread,
            onOpenSettings = onOpenSettings,
            onSyncNow = ::refresh,
            onDismiss = { showCommandPalette = false },
        )
    }

    val attentionCount = remember(threads) {
        threads.count { it.needsAttention() }
    }

    val filteredThreads = remember(threads, selectedFilter, searchQuery) {
        val q = searchQuery.trim().lowercase()
        threads.filter { t ->
            if (t.isSubagent && q.isEmpty() && selectedFilter != ThreadFilter.Attention) return@filter false
            val matchesFilter = when (selectedFilter) {
                ThreadFilter.Active -> t.archivedAt == null && t.settledOverride != "settled"
                ThreadFilter.Settled -> t.archivedAt == null && t.settledOverride == "settled"
                ThreadFilter.Attention -> t.needsAttention()
                ThreadFilter.Pinned -> t.archivedAt == null && t.pinnedAt != null
                ThreadFilter.All -> t.archivedAt == null
                ThreadFilter.Archived -> t.archivedAt != null
            }
            if (!matchesFilter) return@filter false
            if (q.isEmpty()) return@filter true
            t.title.lowercase().contains(q) ||
                (t.latestVisibleMessageText?.lowercase()?.contains(q) == true) ||
                (t.branch?.lowercase()?.contains(q) == true) ||
                t.threadId.lowercase().contains(q)
        }
    }

    val threadSections = remember(filteredThreads, selectedFilter) {
        if (selectedFilter == ThreadFilter.All) {
            listOf(
                "Unsettled" to filteredThreads.filter { it.settledOverride != "settled" },
                "Settled" to filteredThreads.filter { it.settledOverride == "settled" },
            )
        } else {
            listOf(selectedFilter.label to filteredThreads)
        }.filter { it.second.isNotEmpty() }
    }

    val update by syncManager.appUpdater.checks.available.collectAsStateWithLifecycle()
    val connection by syncManager.connectionSummary.collectAsStateWithLifecycle()
    val currentLists by syncManager.currentLists.collectAsStateWithLifecycle()
    // A late live response can repair the active list, but cannot confirm the archive.
    val archiveFailure = checkedArchive && selectedFilter == ThreadFilter.Archived
    LaunchedEffect(currentLists, failedIds, archiveFailure) {
        if (!archiveFailure) failedIds = failedIds - currentLists
    }
    val activeIds by syncManager.activeEnvironmentIds.collectAsStateWithLifecycle()
    val failedServers = failedIds.filter { it in activeIds }.mapNotNull { envById[it]?.label }
    val hasAuthError = environments.any { it.id in activeIds && it.connectionState == "auth_error" }

    Scaffold(
        containerColor = T3Colors.Background,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = T3Colors.Background,
                    titleContentColor = T3Colors.Foreground,
                ),
                title = {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = "T3",
                            style = MaterialTheme.typography.titleLarge,
                            fontWeight = FontWeight.Bold,
                        )
                        if (environments.isNotEmpty()) {
                            ConnectionDot(
                                connected = connection.first,
                                total = connection.second,
                                refreshing = isRefreshing,
                                stale = failedServers.isNotEmpty() || currentLists.size < connection.first,
                                hasAuthError = hasAuthError,
                            )
                        }
                    }
                },
                actions = {
                    IconButton(onClick = {
                        searchOpen = !searchOpen
                        if (!searchOpen) searchQuery = ""
                    }) {
                        Icon(
                            imageVector = if (searchOpen) Icons.Outlined.Close else Icons.Outlined.Search,
                            contentDescription = "Search threads",
                            tint = T3Colors.Muted,
                        )
                    }
                    IconButton(onClick = { showCommandPalette = true }) {
                        Icon(
                            imageVector = Icons.Outlined.Terminal,
                            contentDescription = "Quick switcher",
                            tint = T3Colors.Muted,
                        )
                    }
                    IconButton(onClick = onOpenSettings) {
                        BadgedBox(badge = {
                            if (update != null) Badge(containerColor = T3Colors.Accent)
                        }) {
                            Icon(
                                imageVector = Icons.Outlined.Settings,
                                contentDescription = if (update == null) "Servers & settings" else "Servers & settings, update available",
                                tint = T3Colors.Muted,
                            )
                        }
                    }
                },
            )
        },
        floatingActionButton = {
            if (activeIds.isNotEmpty()) {
                FloatingActionButton(
                    onClick = onOpenNewThread,
                    containerColor = T3Colors.Accent,
                    contentColor = Color(0xFF042016),
                ) {
                    Icon(Icons.Default.Add, contentDescription = "New thread")
                }
            }
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            if (environmentsState == null) {
                return@Column
            }
            if (environments.isEmpty()) {
                EmptyNoServersView(onAddServer = onOpenSettings)
                return@Column
            }

            if (searchOpen) {
                OutlinedTextField(
                    value = searchQuery,
                    onValueChange = { searchQuery = it },
                    placeholder = { Text("Filter threads, branches, or IDs…") },
                    singleLine = true,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 6.dp),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedBorderColor = T3Colors.Accent,
                        unfocusedBorderColor = T3Colors.Border,
                        focusedContainerColor = T3Colors.Surface,
                        unfocusedContainerColor = T3Colors.Surface,
                    ),
                )
            }

            // Filter bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for (filter in ThreadFilter.entries) {
                    val label = if (filter == ThreadFilter.Attention && attentionCount > 0) {
                        "${filter.label} ($attentionCount)"
                    } else {
                        filter.label
                    }
                    FilterChip(
                        selected = selectedFilter == filter,
                        onClick = {
                            selectedFilter = filter
                            if (filter == ThreadFilter.Archived) refresh()
                        },
                        label = { Text(label, style = MaterialTheme.typography.labelMedium) },
                        colors = FilterChipDefaults.filterChipColors(
                            selectedContainerColor = if (filter == ThreadFilter.Attention && attentionCount > 0) {
                                T3Colors.WarningSurface
                            } else {
                                T3Colors.AccentSurface
                            },
                            selectedLabelColor = if (filter == ThreadFilter.Attention && attentionCount > 0) {
                                T3Colors.Warning
                            } else {
                                T3Colors.Accent
                            },
                            containerColor = T3Colors.Surface,
                            labelColor = T3Colors.Muted,
                        ),
                        border = FilterChipDefaults.filterChipBorder(
                            enabled = true,
                            selected = selectedFilter == filter,
                            borderColor = T3Colors.Border,
                            selectedBorderColor = Color.Transparent,
                        ),
                    )
                }
            }

            if (failedServers.isNotEmpty()) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = if (failedServers.size == 1) {
                            "Couldn’t refresh ${failedServers.first()}. Threads may be out of date."
                        } else {
                            "Couldn’t refresh ${failedServers.size} servers. Some threads may be out of date."
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = T3Colors.Warning,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = ::refresh, enabled = !isRefreshing) { Text("Retry") }
                }
            }

            // Retract the drag affordance on release. The header stays on Checking
            // without animating over the first row for the whole network wait.
            val pullState = rememberPullToRefreshState()
            PullToRefreshBox(
                state = pullState,
                isRefreshing = false,
                onRefresh = {
                    scope.launch { pullState.animateToHidden() }
                    refresh()
                },
                modifier = Modifier.fillMaxSize(),
            ) {
                if (filteredThreads.isEmpty()) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .verticalScroll(rememberScrollState())
                            .padding(32.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = when {
                                isRefreshing -> "Checking for threads…"
                                failedServers.isNotEmpty() -> "No saved threads in ${selectedFilter.label}"
                                searchQuery.isNotBlank() -> "No matching threads"
                                else -> "No threads in ${selectedFilter.label}"
                            },
                            color = T3Colors.Muted,
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                } else {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(
                            start = 12.dp,
                            end = 12.dp,
                            top = 4.dp,
                            bottom = 88.dp,
                        ),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        for ((section, sectionThreads) in threadSections) {
                            item(key = "section:$section") {
                                Text(
                                    text = "$section (${sectionThreads.size})",
                                    style = MaterialTheme.typography.labelLarge,
                                    color = T3Colors.Muted,
                                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 8.dp),
                                )
                            }
                            items(
                                items = sectionThreads,
                                key = { "${it.environmentId}:${it.threadId}" },
                            ) { thread ->
                                val project = projectByKey["${thread.environmentId}:${thread.projectId}"]
                                val env = envById[thread.environmentId]
                                ThreadRowCard(
                                    thread = thread,
                                    project = project,
                                    env = env,
                                    showEnvBadge = environments.size > 1,
                                    onClick = { onOpenThread(thread.environmentId, thread.threadId) },
                                    onCopyId = { copyToClipboard(context, "thread ID", thread.threadId) },
                                    onTogglePin = {
                                        actions.perform("Could not confirm the pin change.") {
                                            syncManager.togglePin(thread.environmentId, thread.threadId, thread.pinnedAt == null)
                                        }
                                    },
                                    onToggleSettle = {
                                        actions.perform("Could not confirm the settled state change.") {
                                            syncManager.toggleSettle(
                                                thread.environmentId,
                                                thread.threadId,
                                                thread.settledOverride != "settled",
                                            )
                                        }
                                    },
                                    onToggleArchive = {
                                        actions.perform("Could not confirm the archive state change.") {
                                            syncManager.toggleArchive(
                                                thread.environmentId,
                                                thread.threadId,
                                                thread.archivedAt == null,
                                            )
                                        }
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ConnectionDot(connected: Int, total: Int, hasAuthError: Boolean, refreshing: Boolean, stale: Boolean) {
    val (dotColor, text) = when {
        refreshing -> T3Colors.Info to "Checking…"
        hasAuthError -> T3Colors.Destructive to "Auth"
        stale -> T3Colors.Warning to "Cached"
        connected == total && total > 0 -> T3Colors.Accent to if (total > 1) "$connected/$total" else "Live"
        connected > 0 -> T3Colors.Warning to "$connected/$total"
        else -> T3Colors.Warning to "Reconnecting"
    }
    Row(
        modifier = Modifier
            .semantics { liveRegion = LiveRegionMode.Polite }
            .clip(RoundedCornerShape(999.dp))
            .background(T3Colors.SurfaceElevated)
            .padding(horizontal = 8.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Box(
            modifier = Modifier
                .size(7.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(text = text, style = MaterialTheme.typography.labelSmall, color = T3Colors.Muted)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ThreadRowCard(
    thread: ThreadListRow,
    project: ProjectEntity?,
    env: EnvironmentSummary?,
    showEnvBadge: Boolean,
    onClick: () -> Unit,
    onCopyId: () -> Unit,
    onTogglePin: () -> Unit,
    onToggleSettle: () -> Unit,
    onToggleArchive: () -> Unit,
) {
    var menuExpanded by remember { mutableStateOf(false) }
    val isLive = thread.status in setOf("running", "starting", "preparing", "waiting", "queued")
    val borderColor = when {
        thread.hasPendingRequest -> T3Colors.Warning.copy(alpha = 0.65f)
        isLive -> T3Colors.Accent.copy(alpha = 0.45f)
        else -> T3Colors.Border
    }

    Box {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(T3Colors.Surface)
                .border(1.dp, borderColor, RoundedCornerShape(12.dp))
                .combinedClickable(
                    onClick = onClick,
                    onLongClick = { menuExpanded = true },
                )
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            // Top metadata row: status dot + project + branch + time
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    val statusColor = when {
                        thread.hasPendingRequest -> T3Colors.Warning
                        isLive -> T3Colors.Accent
                        thread.status == "failed" -> T3Colors.Destructive
                        else -> T3Colors.Subtle
                    }
                    Box(
                        modifier = Modifier
                            .size(8.dp)
                            .clip(CircleShape)
                            .background(statusColor),
                    )
                    if (showEnvBadge && env != null) {
                        Text(
                            text = env.label,
                            style = MaterialTheme.typography.labelSmall,
                            color = T3Colors.Info,
                            maxLines = 1,
                        )
                        Text("·", color = T3Colors.Subtle, style = MaterialTheme.typography.labelSmall)
                    }
                    Text(
                        text = project?.title ?: thread.projectId,
                        style = MaterialTheme.typography.labelMedium,
                        color = T3Colors.Muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (!thread.branch.isNullOrBlank()) {
                        Text(
                            text = thread.branch,
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = T3Colors.Subtle,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .clip(RoundedCornerShape(4.dp))
                                .background(T3Colors.SurfaceElevated)
                                .padding(horizontal = 5.dp, vertical = 1.dp),
                        )
                    }
                }
                Spacer(Modifier.width(8.dp))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (thread.pinnedAt != null) {
                        Icon(
                            imageVector = Icons.Outlined.PushPin,
                            contentDescription = "Pinned",
                            tint = T3Colors.Accent,
                            modifier = Modifier.size(13.dp),
                        )
                    }
                    Text(
                        text = formatRelativeTime(thread.updatedAt),
                        style = MaterialTheme.typography.labelSmall,
                        color = T3Colors.Subtle,
                    )
                }
            }

            // Title
            Text(
                text = thread.title,
                style = MaterialTheme.typography.titleSmall,
                color = T3Colors.Foreground,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )

            // Latest visible message preview
            if (!thread.latestVisibleMessageText.isNullOrBlank()) {
                Text(
                    text = thread.latestVisibleMessageText.replace('\n', ' ').trim(),
                    style = MaterialTheme.typography.bodySmall,
                    color = T3Colors.Muted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            // Actionable chips: Pending Approval / Question / PR / Synced badge
            if (thread.hasPendingRequest || thread.linkedPrNumber != null || isLive) {
                Row(
                    modifier = Modifier.padding(top = 2.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (thread.hasPendingRequest) {
                        val badge = when (thread.pendingRequestKind) {
                            "user_input" -> "Needs answer"
                            "user_only" -> "Action needed"
                            else -> "Approval needed"
                        }
                        Text(
                            text = badge,
                            style = MaterialTheme.typography.labelSmall,
                            color = T3Colors.Warning,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(T3Colors.WarningSurface)
                                .padding(horizontal = 7.dp, vertical = 2.dp),
                        )
                    }
                    if (isLive) {
                        Text(
                            text = thread.status.replaceFirstChar { it.uppercase() },
                            style = MaterialTheme.typography.labelSmall,
                            color = T3Colors.Accent,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(T3Colors.AccentSurface)
                                .padding(horizontal = 7.dp, vertical = 2.dp),
                        )
                    }
                    if (thread.linkedPrNumber != null) {
                        Text(
                            text = "PR #${thread.linkedPrNumber}",
                            style = MaterialTheme.typography.labelSmall,
                            color = T3Colors.Info,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(T3Colors.InfoSurface)
                                .padding(horizontal = 7.dp, vertical = 2.dp),
                        )
                    }
                }
            }
        }

        DropdownMenu(
            expanded = menuExpanded,
            onDismissRequest = { menuExpanded = false },
            containerColor = T3Colors.SurfaceElevated,
        ) {
            DropdownMenuItem(
                text = { Text("Copy thread ID") },
                leadingIcon = { Icon(Icons.Outlined.ContentCopy, null, Modifier.size(18.dp)) },
                onClick = {
                    menuExpanded = false
                    onCopyId()
                },
            )
            DropdownMenuItem(
                text = { Text(if (thread.pinnedAt != null) "Unpin" else "Pin") },
                leadingIcon = { Icon(Icons.Outlined.PushPin, null, Modifier.size(18.dp)) },
                onClick = {
                    menuExpanded = false
                    onTogglePin()
                },
            )
            DropdownMenuItem(
                text = { Text(if (thread.settledOverride == "settled") "Move to Active" else "Settle") },
                leadingIcon = { Icon(Icons.Outlined.CheckCircle, null, Modifier.size(18.dp)) },
                onClick = {
                    menuExpanded = false
                    onToggleSettle()
                },
            )
            DropdownMenuItem(
                text = { Text(if (thread.archivedAt != null) "Unarchive" else "Archive") },
                leadingIcon = {
                    Icon(
                        if (thread.archivedAt != null) Icons.Outlined.Unarchive else Icons.Outlined.Archive,
                        null,
                        Modifier.size(18.dp),
                    )
                },
                onClick = {
                    menuExpanded = false
                    onToggleArchive()
                },
            )
        }
    }
}

@Composable
private fun EmptyNoServersView(onAddServer: () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            imageVector = Icons.Outlined.Dns,
            contentDescription = null,
            tint = T3Colors.Accent,
            modifier = Modifier.size(48.dp),
        )
        Spacer(Modifier.height(16.dp))
        Text(
            text = "Connect a T3 Code server",
            style = MaterialTheme.typography.titleLarge,
            color = T3Colors.Foreground,
        )
        Spacer(Modifier.height(8.dp))
        Text(
            text = "Pair directly over Tailscale, LAN, or HTTPS. Your conversations stay continuously mirrored in local SQLite.",
            style = MaterialTheme.typography.bodyMedium,
            color = T3Colors.Muted,
        )
        Spacer(Modifier.height(24.dp))
        Button(
            onClick = onAddServer,
            colors = ButtonDefaults.buttonColors(
                containerColor = T3Colors.Accent,
                contentColor = Color(0xFF042016),
            ),
        ) {
            Text("Add Server")
        }
    }
}
