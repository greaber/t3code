package codes.t3.android.ui.home

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.material.icons.automirrored.outlined.HelpOutline
import androidx.compose.material.icons.outlined.Alarm
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.HourglassEmpty
import androidx.compose.material.icons.outlined.Lightbulb
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Schedule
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
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import codes.t3.android.R
import codes.t3.android.T3Application
import codes.t3.android.data.EnvironmentSummary
import codes.t3.android.data.ProjectEntity
import codes.t3.android.protocol.SnoozePresetSetting
import codes.t3.android.protocol.snoozeWakeLabel
import codes.t3.android.protocol.snoozeWakeLabels
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.protocol.InboxLine
import codes.t3.android.ui.thread.DismissedLine
import codes.t3.android.ui.thread.SettleUndo
import codes.t3.android.ui.thread.ThreadActions
import codes.t3.android.ui.thread.ThreadKey
import codes.t3.android.ui.components.copyToClipboard
import codes.t3.android.ui.components.formatRelativeTime
import codes.t3.android.ui.palette.CommandPaletteSheet
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch

enum class ThreadFilter(val label: String) {
    All("All"),
    Active("Unsettled"),
    Settled("Settled"),
    Attention("Attention"),
    Pinned("Pinned"),
    Archived("Archived"),
}

/** Keeps the cards' ages right while nothing else redraws them. */
private val minuteClock = flow {
    while (true) {
        val now = System.currentTimeMillis()
        emit(now)
        delay(60_000 - now % 60_000)
    }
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
    val home = (LocalContext.current.applicationContext as T3Application).home
    val sidebar by home.sidebar.collectAsStateWithLifecycle()
    val now by minuteClock.collectAsStateWithLifecycle(initialValue = System.currentTimeMillis())
    var expanded by rememberSaveable { mutableStateOf(listOf(Shelf.NeedsYou, Shelf.Pinned, Shelf.Active)) }
    var childrenOf by remember { mutableStateOf<ThreadKey?>(null) }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val snackbars = remember { SnackbarHostState() }
    val undo = actions.settleUndo
    LaunchedEffect(undo) {
        if (undo == null) return@LaunchedEffect
        try {
            val result = snackbars.showSnackbar(
                context.getString(R.string.thread_settled),
                context.getString(R.string.thread_undo),
                duration = SnackbarDuration.Short,
            )
            if (result == SnackbarResult.ActionPerformed && actions.settleUndo === undo) {
                actions.changeSettlement(undo.key) {
                    syncManager.undoSettle(undo.key.environmentId, undo.key.threadId, undo.pinned, undo.sidebar) {
                        home.sidebar.value.row(undo.key)?.snoozeToRestore(undo.sidebar, System.currentTimeMillis())
                    }
                }
            }
        } finally {
            if (actions.settleUndo === undo) actions.dismissUndo(undo.key)
        }
    }

    val dismissed = actions.dismissed
    LaunchedEffect(dismissed) {
        if (dismissed == null) return@LaunchedEffect
        try {
            val result = snackbars.showSnackbar(
                context.getString(R.string.thread_line_dismissed),
                context.getString(R.string.thread_undo),
                duration = SnackbarDuration.Short,
            )
            if (result == SnackbarResult.ActionPerformed && actions.dismissed === dismissed) {
                actions.perform("Could not bring the line back.") {
                    syncManager.setLineDismissed(dismissed.key.environmentId, dismissed.key.threadId, dismissed.line, false)
                }
            }
        } finally {
            actions.forgetDismissed(dismissed)
        }
    }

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
            threads = sidebar.listed.map { it.thread },
            searchableThreads = sidebar.searchable.map { it.thread } + sidebar.offline,
            envById = envById,
            onOpenThread = onOpenThread,
            onNewThread = onOpenNewThread,
            onOpenSettings = onOpenSettings,
            onSyncNow = ::refresh,
            onDismiss = { showCommandPalette = false },
        )
    }

    childrenOf?.let { parent ->
        val cached = sidebar.rows.find { it.thread.key == parent }?.children.orEmpty()
        var family by remember(parent) { mutableStateOf<Map<String, String>?>(null) }
        var unavailable by remember(parent) { mutableStateOf(false) }
        // The lightweight list omits idle local subagents.
        LaunchedEffect(parent) {
            try {
                family = syncManager.childThreads(parent.environmentId, parent.threadId)
            } catch (_: Exception) {
                currentCoroutineContext().ensureActive()
                unavailable = true
            }
        }
        val children = buildMap {
            cached.forEach { put(it.key, it.title) }
            family?.forEach { (id, title) -> putIfAbsent(ThreadKey(parent.environmentId, id), title) }
        }
        ModalBottomSheet(onDismissRequest = { childrenOf = null }, containerColor = T3Colors.Surface) {
            LazyColumn(Modifier.fillMaxWidth().padding(16.dp)) {
                item { Text("Child threads", style = MaterialTheme.typography.titleMedium) }
                items(children.keys.toList()) { child ->
                    TextButton(modifier = Modifier.fillMaxWidth(), onClick = {
                        childrenOf = null
                        onOpenThread(child.environmentId, child.threadId)
                    }) {
                        Column(Modifier.weight(1f)) {
                            Text(children.getValue(child), color = T3Colors.Foreground)
                            if (cached.any { it.key == child && it.needsAttention() }) {
                                Text("Needs input", style = MaterialTheme.typography.labelSmall, color = T3Colors.Warning)
                            }
                        }
                        Text(envById[child.environmentId]?.label.orEmpty(), color = T3Colors.Muted)
                    }
                }
                item {
                    when {
                        unavailable -> Text("Couldn’t load the full list.", color = T3Colors.Muted)
                        family == null -> Text("Loading…", color = T3Colors.Muted)
                        children.isEmpty() -> Text("No child threads", color = T3Colors.Muted)
                    }
                }
            }
        }
    }

    val attentionCount = sidebar.attention.size
    val threadSections = remember(sidebar, selectedFilter, searchQuery) {
        val q = searchQuery.trim()
        val current = when {
            selectedFilter == ThreadFilter.Attention -> sidebar.attention
            selectedFilter == ThreadFilter.Archived -> sidebar.rows.filter { it.shelf == Shelf.Archived }
            q.isNotEmpty() -> sidebar.searchable.filter { it.shelf != Shelf.Archived }
            else -> sidebar.listed
        }
        val rows = if (selectedFilter == ThreadFilter.Attention) current else current +
            sidebar.offline.filter { (it.archivedAt != null) == (selectedFilter == ThreadFilter.Archived) }
                .map { SidebarRow(it, Shelf.Offline, it.updatedAt, emptyList(), false, false, false) }
        rows.filter { row ->
            val t = row.thread
            val matches = when (selectedFilter) {
                ThreadFilter.Active -> t.settledOverride != "settled"
                ThreadFilter.Settled -> t.settledOverride == "settled"
                ThreadFilter.Pinned -> t.pinnedAt != null
                else -> true
            }
            matches && (q.isEmpty() || t.title.contains(q, true) ||
                t.latestVisibleMessageText?.contains(q, true) == true ||
                t.branch?.contains(q, true) == true || t.threadId.contains(q, true))
        }.groupBy { it.shelf }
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
        snackbarHost = {
            SnackbarHost(snackbars) { data ->
                Snackbar(
                    snackbarData = data,
                    containerColor = T3Colors.SurfaceHover,
                    contentColor = T3Colors.Foreground,
                    actionColor = T3Colors.Accent,
                )
            }
        },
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
                                connected = currentLists.size,
                                reachable = connection.first,
                                total = connection.second,
                                refreshing = isRefreshing,
                                stale = failedServers.isNotEmpty(),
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
                if (threadSections.isEmpty()) {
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
                            val collapsible = selectedFilter == ThreadFilter.All && searchQuery.isBlank()
                            val open = !collapsible || section in expanded
                            item(key = "section:$section") {
                                val label = when (section) {
                                    Shelf.NeedsYou -> stringResource(R.string.home_needs_you)
                                    Shelf.Active -> "Inbox"
                                    else -> section.name
                                }
                                Row(
                                    Modifier.fillMaxWidth().clickable(enabled = collapsible) {
                                        expanded = if (open) expanded - section else expanded + section
                                    }.padding(horizontal = 4.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        text = "$label (${sectionThreads.size})",
                                        style = MaterialTheme.typography.labelLarge,
                                        color = if (section == Shelf.NeedsYou) T3Colors.Accent else T3Colors.Muted,
                                        modifier = Modifier.weight(1f),
                                    )
                                    if (collapsible) Icon(
                                        if (open) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                                        if (open) "Collapse $label" else "Expand $label",
                                        tint = T3Colors.Muted,
                                    )
                                }
                            }
                            if (!open) continue
                            items(
                                items = sectionThreads,
                                key = { "${it.thread.environmentId}:${it.thread.threadId}" },
                            ) { row ->
                                val thread = row.thread
                                val project = projectByKey["${thread.environmentId}:${thread.projectId}"]
                                val env = envById[thread.environmentId]
                                ThreadRowCard(
                                    row = row,
                                    now = now,
                                    onShowChildren = { childrenOf = thread.key },
                                    project = project,
                                    env = env,
                                    showEnvBadge = environments.size > 1,
                                    onClick = { onOpenThread(thread.environmentId, thread.threadId) },
                                    onCopyId = { copyToClipboard(context, "thread ID", thread.threadId) },
                                    onTogglePin = {
                                        actions.dismissUndo(thread.key)
                                        actions.perform("Could not confirm the pin change.") {
                                            syncManager.togglePin(thread.environmentId, thread.threadId, thread.pinnedAt == null)
                                        }
                                    },
                                    onToggleSettle = {
                                        val settle = thread.settledOverride != "settled"
                                        val before = if (settle) {
                                            SettleUndo(thread.key, thread.pinnedAt != null, thread.sidebar, row.shelf)
                                        } else null
                                        actions.changeSettlement(thread.key, before, onSettled = { scope.isActive }) {
                                            syncManager.toggleSettle(thread.environmentId, thread.threadId, settle)
                                        }
                                    },
                                    onDismissLine = { line ->
                                        actions.dismissLine(DismissedLine(thread.key, line), onDismissed = { scope.isActive }) {
                                            syncManager.setLineDismissed(thread.environmentId, thread.threadId, line, true)
                                        }
                                    },
                                    snoozePresets = syncManager.snoozePresets,
                                    latestRow = { home.sidebar.value.row(thread.key) },
                                    onSnooze = { until ->
                                        actions.dismissUndo(thread.key)
                                        actions.perform("Could not confirm the snooze change.") {
                                            syncManager.setSnooze(thread.environmentId, thread.threadId, until)
                                        }
                                    },
                                    onToggleArchive = {
                                        actions.dismissUndo(thread.key)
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
private fun ConnectionDot(connected: Int, reachable: Int, total: Int, hasAuthError: Boolean, refreshing: Boolean, stale: Boolean) {
    val (dotColor, text) = when {
        refreshing -> T3Colors.Info to "Checking…"
        hasAuthError -> T3Colors.Destructive to "Auth"
        reachable == 0 -> T3Colors.Warning to "Offline"
        stale -> T3Colors.Warning to "Out of date"
        connected == total && total > 0 -> T3Colors.Accent to "Online"
        connected > 0 && connected < total -> T3Colors.Warning to "$connected/$total online"
        else -> T3Colors.Warning to "Syncing…"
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
internal fun ThreadRowCard(
    row: SidebarRow,
    now: Long,
    onShowChildren: () -> Unit,
    project: ProjectEntity?,
    env: EnvironmentSummary?,
    showEnvBadge: Boolean,
    onClick: () -> Unit,
    onCopyId: () -> Unit,
    onTogglePin: () -> Unit,
    onToggleSettle: () -> Unit,
    onDismissLine: (InboxLine) -> Unit,
    snoozePresets: StateFlow<Map<String, List<SnoozePresetSetting>>>,
    latestRow: () -> SidebarRow?,
    onSnooze: (until: Long?) -> Unit,
    onToggleArchive: () -> Unit,
) {
    var menuExpanded by remember { mutableStateOf(false) }
    var snoozeExpanded by remember { mutableStateOf(false) }
    val thread = row.thread
    val attention = row.shelf != Shelf.Offline && (row.needsAttention || row.childRequest)
    val working = row.remoteWorking || thread.runtime in setOf("running", "starting", "preparing", "waiting", "queued", "idle")
    val isLive = working && env?.connectionState == "connected" && row.shelf != Shelf.Offline
    val woke = thread.hasUnseenScheduledWake(System.currentTimeMillis())
    val failed = thread.runtime == "failed" && !woke && when (row.shelf) {
        Shelf.Settled, Shelf.Archived, Shelf.Snoozed, Shelf.Offline -> false
        else -> true
    }
    val waiting = thread.runtime == "idle" || thread.sidebar.blockedOnThreadWait == true
    val status = when {
        row.shelf == Shelf.Offline -> "Offline"
        row.needsAttention && thread.hasPendingRequest -> when (thread.pendingRequestKind) {
            // The card already shows each question.
            "user_input", "user_only" -> if (row.facts.isEmpty() || thread.sidebar.questions.isNullOrEmpty()) "Needs input" else null
            else -> "Approval needed"
        }
        row.childRequest -> "Child needs input"
        attention && thread.sidebar.hasGuestRequest == true -> "Guest request"
        attention && thread.planReady -> "Plan ready"
        working && !isLive -> "Offline"
        thread.runtime == "preparing" -> "Preparing"
        // A card that says what the thread waits for needs no Waiting label.
        waiting && row.facts.none { it.kind == ThreadFact.Kind.Waiting } -> "Waiting"
        isLive && !waiting -> "Working"
        failed -> "Failed"
        woke -> "Woke"
        else -> null
    }
    val wantsAttention = row.shelf != Shelf.Offline &&
        (attention || row.shelf == Shelf.NeedsYou || failed || woke || row.unread && row.shelf <= Shelf.Working)
    val borderColor = when {
        attention || row.asks -> T3Colors.Warning.copy(alpha = 0.65f)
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
                        attention || row.asks -> T3Colors.Warning
                        isLive -> T3Colors.Accent
                        failed -> T3Colors.Destructive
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
                    if (row.shelf == Shelf.Snoozed) {
                        // The clock tells a wake time from an age at a glance.
                        Icon(
                            imageVector = Icons.Outlined.Schedule,
                            contentDescription = "Snoozed",
                            tint = T3Colors.Info,
                            modifier = Modifier.size(13.dp),
                        )
                    }
                    if (status == null && row.unread && row.shelf <= Shelf.Working) {
                        Text("New", style = MaterialTheme.typography.labelSmall, color = T3Colors.Info)
                    }
                    Text(
                        text = if (row.shelf == Shelf.Snoozed) {
                            val labels = remember(row.timestamp) { snoozeWakeLabels(row.timestamp) }
                            labels.collectAsStateWithLifecycle(snoozeWakeLabel(row.timestamp, System.currentTimeMillis())).value
                        } else {
                            formatRelativeTime(thread.sidebar.activityAt ?: thread.updatedAt, now)
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = if (row.shelf == Shelf.Snoozed) T3Colors.Info else T3Colors.Subtle,
                    )
                }
            }

            // Title
            Text(
                text = thread.title,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = if (wantsAttention) FontWeight.SemiBold else FontWeight.Normal,
                color = T3Colors.Foreground,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )

            val headline = row.suggestion?.headline?.takeIf { row.shelf == Shelf.NeedsYou }
            (headline ?: status)?.let { label ->
                Text(
                    text = label,
                    style = MaterialTheme.typography.labelSmall,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    color = when {
                        headline != null -> T3Colors.Foreground
                        attention -> T3Colors.Warning
                        isLive -> T3Colors.Accent
                        label == "Failed" -> T3Colors.Destructive
                        else -> T3Colors.Info
                    },
                )
            }
            row.facts.forEach { fact ->
                key(fact) {
                    FactLine(fact, onDismiss = thread.dismissibleLine(fact)?.let { line -> { onDismissLine(line) } })
                }
            }

            val opened = thread.sidebar.lastOpenedAt?.takeIf { row.shelf <= Shelf.Working }?.let { openedLabel(it, now) }
            if (opened != null || thread.linkedPrNumber != null || row.children.isNotEmpty()) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (opened != null) Text(
                        text = opened,
                        style = MaterialTheme.typography.labelSmall,
                        color = T3Colors.Muted,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    thread.linkedPrNumber?.let {
                        Text("PR #$it", style = MaterialTheme.typography.labelSmall, color = T3Colors.Info)
                    }
                    if (row.children.isNotEmpty()) Text(
                        "Child threads",
                        style = MaterialTheme.typography.labelMedium,
                        color = T3Colors.Info,
                        modifier = Modifier.clickable(onClick = onShowChildren).padding(vertical = 6.dp),
                    )
                }
            }
        }

        DropdownMenu(
            expanded = menuExpanded,
            onDismissRequest = { menuExpanded = false },
            containerColor = T3Colors.SurfaceElevated,
        ) {
            DropdownMenuItem(
                text = { Text("Child threads") },
                onClick = {
                    menuExpanded = false
                    onShowChildren()
                },
            )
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
                text = {
                    val settled = thread.settledOverride == "settled"
                    Text(stringResource(if (settled) R.string.thread_move_to_inbox else R.string.thread_settle))
                },
                leadingIcon = { Icon(Icons.Outlined.CheckCircle, null, Modifier.size(18.dp)) },
                onClick = {
                    menuExpanded = false
                    onToggleSettle()
                },
            )
            SnoozeMenuItem(
                row = row,
                onSnooze = {
                    menuExpanded = false
                    snoozeExpanded = true
                },
                onWake = {
                    menuExpanded = false
                    onSnooze(null)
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
        SnoozeTimesMenu(
            expanded = snoozeExpanded,
            environmentId = thread.environmentId,
            presets = snoozePresets,
            row = latestRow,
            onDismiss = { snoozeExpanded = false },
            onPick = onSnooze,
        )
    }
}

private fun openedLabel(at: Long, now: Long): String {
    if (at == 0L) return "Not opened yet"
    val age = formatRelativeTime(at, now)
    return if (age == "now") "Opened just now" else "Opened $age ago"
}

/** Wraps in full: a cut-off question says too little to act on. */
@Composable
private fun FactLine(fact: ThreadFact, onDismiss: (() -> Unit)?) {
    val (icon, color) = when (fact.kind) {
        ThreadFact.Kind.Ask -> Icons.AutoMirrored.Outlined.HelpOutline to T3Colors.Warning
        ThreadFact.Kind.Waiting -> Icons.Outlined.HourglassEmpty to T3Colors.Muted
        ThreadFact.Kind.Overdue -> Icons.Outlined.Alarm to T3Colors.Warning
        ThreadFact.Kind.FollowUp -> Icons.Outlined.Lightbulb to T3Colors.Info
        ThreadFact.Kind.Ready -> Icons.Outlined.Check to T3Colors.Accent
    }
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Icon(icon, contentDescription = null, tint = color, modifier = Modifier.padding(top = 1.dp).size(14.dp))
        Text(fact.text, style = MaterialTheme.typography.bodySmall, color = color, modifier = Modifier.weight(1f))
        if (onDismiss != null) {
            // No taller than its line: a tap just outside a small target still reaches the nearest one.
            Box(
                modifier = Modifier.width(36.dp).clip(RoundedCornerShape(6.dp))
                    .clickable(onClickLabel = stringResource(R.string.thread_line_dismiss), role = Role.Button, onClick = onDismiss),
                contentAlignment = Alignment.TopEnd,
            ) {
                Icon(
                    Icons.Outlined.Close,
                    contentDescription = stringResource(R.string.thread_line_dismiss_named, fact.text),
                    tint = T3Colors.Subtle,
                    modifier = Modifier.padding(top = 1.dp, end = 2.dp).size(16.dp),
                )
            }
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
