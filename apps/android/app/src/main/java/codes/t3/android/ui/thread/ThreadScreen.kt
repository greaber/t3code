package codes.t3.android.ui.thread

import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Difference
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.StopCircle
import androidx.compose.material.icons.outlined.Unarchive
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FabPosition
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import codes.t3.android.R
import codes.t3.android.T3Application
import codes.t3.android.data.EnvironmentSummary
import codes.t3.android.data.OutboxEntity
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.ProjectEntity
import codes.t3.android.data.ThreadEntity
import codes.t3.android.data.ThreadItemEntity
import codes.t3.android.data.isQueuedPrompt
import codes.t3.android.protocol.AudioModel
import codes.t3.android.protocol.ProviderOption
import codes.t3.android.protocol.ProviderOptionSelection
import codes.t3.android.protocol.ProviderSkillOption
import codes.t3.android.protocol.ProviderSlashCommandOption
import codes.t3.android.protocol.RpcFailureException
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3Commands
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.protocol.UserQuestion
import codes.t3.android.protocol.ThreadRuntime
import codes.t3.android.protocol.ThreadSuggestion
import codes.t3.android.protocol.SuggestionHistory
import codes.t3.android.protocol.steerTarget
import codes.t3.android.protocol.WorkspaceCatalog
import codes.t3.android.protocol.audioModel
import codes.t3.android.sync.MirrorRoutes
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.components.AudioPreview
import codes.t3.android.ui.components.ComposerAudio
import codes.t3.android.ui.components.ComposerCompletionLogic
import codes.t3.android.ui.components.ComposerCompletionPanel
import codes.t3.android.ui.components.MarkdownText
import codes.t3.android.ui.components.RecordAudioButton
import codes.t3.android.ui.components.copyToClipboard
import codes.t3.android.ui.components.BindComposerAudio
import codes.t3.android.ui.home.SnoozeMenuItem
import codes.t3.android.ui.home.SnoozeTimesMenu
import codes.t3.android.ui.review.PullRequestSheet
import codes.t3.android.ui.theme.T3Colors
import java.net.URLDecoder
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonObject

// A files or diff screen removes the composer from composition while its navigation entry stays alive.
private class ThreadComposerDraft(envId: String, threadId: String) : ViewModel() {
    val audio = ComposerAudio(viewModelScope, envId, threadId)
    val sendingAudio = mutableStateOf(false)

    override fun onCleared() {
        audio.discard()
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ThreadScreen(
    envId: String,
    threadId: String,
    syncManager: T3SyncManager,
    scrollPositions: ThreadScrollPositions,
    actions: ThreadActions = threadActions(),
    onBack: () -> Unit,
    onSettled: () -> Boolean,
    onOpenDiff: (envId: String, threadId: String) -> Unit,
    onOpenFiles: (envId: String, cwd: String, title: String) -> Unit,
    onOpenThread: (envId: String, threadId: String) -> Unit = { _, _ -> },
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    val key = remember(envId, threadId) { ThreadKey(envId, threadId) }
    val activeEnvironments by syncManager.activeEnvironmentIds.collectAsStateWithLifecycle()
    val canSendHere = envId in activeEnvironments
    LifecycleResumeEffect(syncManager, envId, threadId) {
        syncManager.setFocusedThread(envId, threadId)
        onPauseOrDispose {
            syncManager.clearFocusedThread(envId, threadId)
        }
    }

    val db = syncManager.db
    val allEnvironments by remember(db) { db.environments().observeSummaries() }
        .collectAsStateWithLifecycle(initialValue = emptyList())
    val allProjects by remember(db) { db.projects().observeAll() }
        .collectAsStateWithLifecycle(initialValue = emptyList())
    val thread by remember(db, envId, threadId) { db.threads().observeById(envId, threadId) }
        .collectAsStateWithLifecycle(initialValue = null)
    val home = (context.applicationContext as T3Application).home
    // Starts the list when this screen is restored without Home, so the menu opens with its row.
    LaunchedEffect(home) { home.sidebar.collect {} }
    val sendFailure = stringResource(R.string.suggestion_send_failed)
    val dismissFailure = stringResource(R.string.suggestion_dismiss_failed)
    val keptDraft = stringResource(R.string.suggestion_kept_draft)
    fun discuss(suggestion: ThreadSuggestion) {
        val watcher = suggestion.watcherThreadId ?: return
        scope.launch {
            val available = try {
                syncManager.canDiscussSuggestion(envId, watcher)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
            if (!available) {
                Toast.makeText(context, R.string.suggestion_watcher_unavailable, Toast.LENGTH_LONG).show()
                return@launch
            }
            val target = actions.discussSuggestion(key, suggestion, keptDraft) ?: return@launch
            onOpenThread(target.environmentId, target.threadId)
        }
    }
    fun setSnooze(until: Long?) = actions.perform("Could not confirm the snooze change.") {
        syncManager.setSnooze(envId, threadId, until)
    }
    val rows by remember(db, envId, threadId) {
        combine(
            db.threadItems().observeByThread(envId, threadId).distinctUntilChanged(),
            db.pendingRequests().observePendingForThread(envId, threadId).distinctUntilChanged(),
            ::groupTimelineItems,
        ).combine(db.outbox().observeForThread(envId, threadId)) { timeline, queued ->
            timeline to timeline.unconfirmed(queued)
        }.flowOn(Dispatchers.Default)
    }.collectAsStateWithLifecycle(initialValue = ThreadTimeline() to emptyList())
    val (history, queued) = rows
    val userCardId = thread?.takeIf { it.hasPendingRequest && it.pendingRequestKind == "user_only" }?.pendingRequestId
    val timeline = remember(history, userCardId) {
        if (userCardId == null) history else history.copy(entries = history.entries.filterNot {
            it is TimelineDisplayEntry.Single && it.item.itemId == userCardId
        })
    }
    val displayEntries = timeline.entries
    val pendingRequests = timeline.pendingRequests
    val outbox = queued.filterNot { row ->
        row.answer != null && pendingRequests.any { it.requestId == row.answer.requestId }
    }

    fun cancelQueued(entry: OutboxEntity) {
        actions.perform(if (entry.answer == null) "Could not remove the message." else "Could not remove the answer.") {
            syncManager.cancelOutboxMessage(entry)
        }
    }

    val env = allEnvironments.firstOrNull { it.id == envId }
    val connectedServers by syncManager.connectedServers.collectAsStateWithLifecycle()
    val currentThread by syncManager.currentThread.collectAsStateWithLifecycle()
    val synced = currentThread?.takeIf { it.environmentId == envId && it.threadId == threadId }
    val syncStatus = when {
        env != null && (env.connectionState != "connected" || envId !in connectedServers) -> "Offline"
        synced == null -> "Syncing…"
        else -> null
    }
    val routes by syncManager.mirrorRoutes.collectAsStateWithLifecycle(initialValue = MirrorRoutes())
    val sourceIdentifier = env?.let { routes.sourceId(it.id) }
    val otherOnlineEnvs = remember(allEnvironments, sourceIdentifier, routes) {
        sourceIdentifier?.let { routes.resumeTargets(allEnvironments, it) }.orEmpty()
    }

    val project = remember(allProjects, envId, thread?.projectId) {
        allProjects.firstOrNull { it.environmentId == envId && it.projectId == thread?.projectId }
    }
    val providers by remember(db, envId) {
        db.environments().observeProvidersJson(envId)
            .distinctUntilChanged()
            .map { raw ->
                if (raw == null) return@map emptyList<ProviderOption>()
                runCatching {
                    T3AuthClient.DefaultJson.decodeFromString(ListSerializer(ProviderOption.serializer()), raw)
                }.getOrDefault(emptyList())
            }
            .flowOn(Dispatchers.Default)
    }.collectAsStateWithLifecycle(initialValue = emptyList())

    val draft = viewModel<ThreadComposerDraft>(key = "${envId.length}:$envId:$threadId") {
        ThreadComposerDraft(envId, threadId)
    }
    val composerValue = actions.value(key)
    val audioModel = providers.audioModel(thread?.providerInstanceId, thread?.model)
    val audio = draft.audio
    BindComposerAudio(audio, audioModel)
    var sendingAudio by draft.sendingAudio
    val settled = thread?.settledOverride == "settled"
    val changingSettlement = actions.isChangingSettlement(key)
    val canChangeSettlement = thread != null && thread?.archivedAt == null && !changingSettlement
    val canSettle = canChangeSettlement && !settled && !sendingAudio && !audio.hasAudio
    fun settle() {
        if (!canSettle) return
        val current = thread ?: return
        actions.changeSettlement(
            key, SettleUndo(key, current.pinnedAt != null, current.sidebar, home.sidebar.value.row(key)?.shelf),
            // A recording started while waiting for the server would be lost on navigation.
            onSettled = { !sendingAudio && !audio.hasAudio && onSettled() },
        ) { syncManager.toggleSettle(envId, threadId, true) }
    }
    BackHandler(enabled = sendingAudio) {
        Toast.makeText(context, R.string.audio_sending, Toast.LENGTH_SHORT).show()
    }
    var headerMenuExpanded by remember { mutableStateOf(false) }
    var snoozeExpanded by remember { mutableStateOf(false) }
    var showRenameDialog by remember { mutableStateOf(false) }
    var showResumeMirrorDialog by remember { mutableStateOf(false) }
    var showModelSheet by remember { mutableStateOf(false) }
    var showModeSheet by remember { mutableStateOf(false) }
    var showPrSheet by remember { mutableStateOf(false) }
    val preferSteer = actions.prefersSteer(key)

    val historyCursor = thread?.historyCursor?.takeIf { it.isNotBlank() }
    val headerSize = if (historyCursor != null) 1 else 0
    val scroll = rememberThreadScroll(scrollPositions, envId, threadId, timeline, outbox, headerSize, userCardId)
    val listState = scroll.list
    var historyPage by remember(envId, threadId, historyCursor) { mutableStateOf(HistoryPage.Ready) }
    fun loadHistory() {
        val cursor = historyCursor ?: return
        if (historyPage == HistoryPage.Loading) return
        historyPage = HistoryPage.Loading
        scope.launch {
            historyPage = try {
                syncManager.loadOlder(envId, threadId, cursor)
                HistoryPage.Ready
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                HistoryPage.Failed
            }
        }
    }
    // A fling can reach the history button before the page arrives. Compose
    // would keep that button pinned, skipping the whole page beneath it.
    SideEffect {
        val visible = listState.layoutInfo.visibleItemsInfo
        if (visible.firstOrNull()?.key != "older") return@SideEffect
        val anchor = visible.getOrNull(1) ?: return@SideEffect
        val newIndex = displayEntries.indexOfHistoryAnchor(anchor.key)
        if (newIndex > 0) {
            listState.requestScrollToItem(newIndex + headerSize, -anchor.offset)
        }
    }

    val firstRequestIndex = displayEntries.size + headerSize
    val request = pendingRequests.firstOrNull()
    // The agent can't read a message while it waits here, so steering closes the question.
    val blockingQuestionId = remember(pendingRequests, queued) {
        pendingRequests.firstOrNull { pending ->
            pending.kind == "user_input" && queued.none { it.answer?.requestId == pending.requestId } &&
                T3ProtocolParser.isDismissibleBlockingQuestion(pending.payloadJson)
        }?.requestId
    }
    val currentLists by syncManager.currentLists.collectAsStateWithLifecycle()

    // Observe the scroll edge, not the cursor. A short page of folded work can
    // leave the reader inside the threshold after the cursor advances.
    val prefetchHistory by rememberUpdatedState {
        if (historyPage == HistoryPage.Ready) loadHistory()
    }
    if (displayEntries.isNotEmpty() && historyCursor != null) {
        LaunchedEffect(listState) {
            snapshotFlow {
                val visible = listState.layoutInfo.visibleItemsInfo.size
                visible > 0 && (
                    (!listState.canScrollForward && !listState.canScrollBackward) ||
                        (listState.isScrollInProgress && listState.lastScrolledBackward &&
                            listState.firstVisibleItemIndex <= visible)
                )
            }.collect { nearStart -> if (nearStart) prefetchHistory() }
        }
    }

    val runtime = ThreadRuntime(thread?.status ?: "idle", thread?.activeRunId)
    val isLive = runtime.isLive
    val stopping = runtime.activeRunId in timeline.stopping
    val availableTarget = runtime.steerTarget(
        synced = syncStatus == null && canSendHere,
        stopping = stopping,
        // A steer closes the blocking question, so only other requests keep the agent from reading it.
        waiting = if (blockingQuestionId != null) pendingRequests.size > 1
            else pendingRequests.isNotEmpty() || thread?.hasPendingRequest == true,
        compacting = runtime.activeRunId in timeline.compacting,
        policy = synced?.steering?.takeIf { it.instanceId == thread?.providerInstanceId },
    )
    val steerTargetRunId = availableTarget?.takeIf { preferSteer }
    val activeDispatchMode = if (steerTargetRunId == null) "queue_after_active" else "steer_active"
    val workspaceCwd = thread?.worktreePath ?: project?.workspaceRoot
    val activeProvider = remember(providers, thread?.providerInstanceId, thread?.model) {
        ComposerCompletionLogic.resolveProvider(providers, thread?.providerInstanceId, thread?.model)
    }
    val catalogInstanceId = activeProvider?.instanceId ?: thread?.providerInstanceId?.takeIf { it.isNotBlank() }
    var workspaceCatalog by remember(envId, catalogInstanceId, workspaceCwd) {
        mutableStateOf<WorkspaceCatalog?>(null)
    }
    var catalogLoading by remember(envId, catalogInstanceId, workspaceCwd) {
        mutableStateOf(false)
    }
    LaunchedEffect(envId, env?.connectionState, catalogInstanceId, workspaceCwd) {
        if (env?.connectionState != "connected") return@LaunchedEffect
        if (catalogInstanceId == null && workspaceCwd.isNullOrBlank()) return@LaunchedEffect
        catalogLoading = true
        runCatching {
            syncManager.fetchWorkspaceCatalog(
                envId = envId,
                instanceId = catalogInstanceId,
                cwd = workspaceCwd,
            )
        }.onSuccess { fetched ->
            workspaceCatalog = fetched
        }
        catalogLoading = false
    }
    val mergedCatalog = remember(activeProvider, workspaceCatalog) {
        ComposerCompletionLogic.mergeCatalogs(activeProvider, workspaceCatalog)
    }

    Scaffold(
        containerColor = T3Colors.Background,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = T3Colors.Background,
                    titleContentColor = T3Colors.Foreground,
                ),
                navigationIcon = {
                    IconButton(onClick = onBack, enabled = !sendingAudio) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                    }
                },
                title = {
                    Column(
                        modifier = Modifier.clickable(enabled = canSendHere, onClickLabel = "Sync now") {
                            syncManager.reloadThread(envId, threadId)
                        },
                    ) {
                        Text(
                            text = thread?.title ?: "Thread",
                            style = MaterialTheme.typography.titleMedium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            if (isLive && syncStatus == null) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(T3Colors.Accent),
                                )
                            }
                            val subtitle = listOfNotNull(
                                syncStatus ?: "Online", project?.title, thread?.branch?.takeIf { it.isNotBlank() }, env?.label,
                            ).joinToString(" · ")
                            Text(
                                text = subtitle.ifEmpty { threadId },
                                style = MaterialTheme.typography.labelSmall,
                                color = if (syncStatus == null) T3Colors.Muted else T3Colors.Warning,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                },
                actions = {
                    if (request != null || userCardId != null) {
                        TextButton(onClick = { scope.launch { scroll.showRequest(firstRequestIndex) } }) {
                            val label = when {
                                request?.kind != "user_input" -> "Review"
                                queued.any { it.answer?.requestId == request.requestId } -> "View reply"
                                else -> "Answer"
                            }
                            Text(label, color = T3Colors.Warning)
                        }
                    } else if (thread?.hasPendingRequest == true) {
                        TextButton(onClick = { syncManager.reloadThread(envId, threadId) }) {
                            Text("Reload request", color = T3Colors.Warning)
                        }
                    }
                    if (!thread?.linkedPrUrl.isNullOrBlank()) {
                        TextButton(onClick = { showPrSheet = true }) {
                            Text(
                                text = thread?.linkedPrNumber?.let { "PR #$it" } ?: "PR",
                                style = MaterialTheme.typography.labelMedium,
                                color = T3Colors.Info,
                            )
                        }
                    }
                    IconButton(onClick = { onOpenDiff(envId, threadId) }) {
                        Icon(
                            imageVector = Icons.Outlined.Difference,
                            contentDescription = "View diff",
                            tint = T3Colors.Muted,
                        )
                    }
                    Box {
                        IconButton(onClick = { headerMenuExpanded = true }) {
                            Icon(
                                imageVector = Icons.Outlined.MoreVert,
                                contentDescription = "Thread actions",
                                tint = T3Colors.Muted,
                            )
                        }
                        DropdownMenu(
                            expanded = headerMenuExpanded,
                            onDismissRequest = { headerMenuExpanded = false },
                            containerColor = T3Colors.SurfaceElevated,
                        ) {
                            DropdownMenuItem(
                                text = { Text("Copy thread ID") },
                                leadingIcon = { Icon(Icons.Outlined.ContentCopy, null, Modifier.size(18.dp)) },
                                onClick = {
                                    headerMenuExpanded = false
                                    copyToClipboard(context, "thread ID", threadId)
                                },
                            )
                            DropdownMenuItem(
                                text = { Text("Copy thread reference") },
                                leadingIcon = { Icon(Icons.Outlined.Code, null, Modifier.size(18.dp)) },
                                onClick = {
                                    headerMenuExpanded = false
                                    val title = thread?.title ?: threadId
                                    copyToClipboard(context, "thread reference", "$title ($threadId)")
                                },
                            )
                            if (otherOnlineEnvs.isNotEmpty()) {
                                DropdownMenuItem(
                                    text = { Text("Resume on another machine…") },
                                    leadingIcon = { Icon(Icons.Outlined.Refresh, null, Modifier.size(18.dp)) },
                                    onClick = {
                                        headerMenuExpanded = false
                                        showResumeMirrorDialog = true
                                    },
                                )
                            }
                            if (!workspaceCwd.isNullOrBlank()) {
                                DropdownMenuItem(
                                    text = { Text("Browse files") },
                                    leadingIcon = { Icon(Icons.Outlined.Folder, null, Modifier.size(18.dp)) },
                                    onClick = {
                                        headerMenuExpanded = false
                                        onOpenFiles(envId, workspaceCwd, project?.title ?: "Files")
                                    },
                                )
                            }
                            DropdownMenuItem(
                                text = { Text("Rename") },
                                leadingIcon = { Icon(Icons.Outlined.Edit, null, Modifier.size(18.dp)) },
                                onClick = {
                                    headerMenuExpanded = false
                                    showRenameDialog = true
                                },
                            )
                            DropdownMenuItem(
                                text = { Text(if (thread?.pinnedAt != null) "Unpin" else "Pin") },
                                leadingIcon = { Icon(Icons.Outlined.PushPin, null, Modifier.size(18.dp)) },
                                onClick = {
                                    headerMenuExpanded = false
                                    actions.perform("Could not confirm the pin change.") {
                                        syncManager.togglePin(envId, threadId, thread?.pinnedAt == null)
                                    }
                                },
                            )
                            DropdownMenuItem(
                                text = {
                                    Text(stringResource(if (settled) R.string.thread_move_to_inbox else R.string.thread_settle))
                                },
                                leadingIcon = { Icon(Icons.Outlined.CheckCircle, null, Modifier.size(18.dp)) },
                                enabled = canSettle || (settled && canChangeSettlement),
                                onClick = {
                                    headerMenuExpanded = false
                                    if (settled) actions.changeSettlement(key) {
                                        syncManager.toggleSettle(envId, threadId, false)
                                    } else settle()
                                },
                            )
                            // Read here, not in the screen: a row changes with every child thread's update.
                            home.sidebar.collectAsStateWithLifecycle().value.row(key)?.let { row ->
                                SnoozeMenuItem(
                                    row = row,
                                    onSnooze = {
                                        headerMenuExpanded = false
                                        snoozeExpanded = true
                                    },
                                    onWake = {
                                        headerMenuExpanded = false
                                        setSnooze(null)
                                    },
                                )
                            }
                            DropdownMenuItem(
                                text = { Text(if (thread?.archivedAt != null) "Unarchive" else "Archive") },
                                leadingIcon = {
                                    Icon(
                                        if (thread?.archivedAt != null) Icons.Outlined.Unarchive else Icons.Outlined.Archive,
                                        null,
                                        Modifier.size(18.dp),
                                    )
                                },
                                onClick = {
                                    headerMenuExpanded = false
                                    actions.perform("Could not confirm the archive state.") {
                                        syncManager.toggleArchive(envId, threadId, thread?.archivedAt == null)
                                    }
                                },
                            )
                        }
                        SnoozeTimesMenu(
                            expanded = snoozeExpanded,
                            environmentId = envId,
                            presets = syncManager.snoozePresets,
                            row = { home.sidebar.value.row(key) },
                            onDismiss = { snoozeExpanded = false },
                            onPick = ::setSnooze,
                        )
                    }
                },
            )
        },
        floatingActionButtonPosition = FabPosition.Center,
        floatingActionButton = {
            if (!scroll.following && listState.canScrollForward) {
                FloatingActionButton(
                    onClick = scroll::jumpToBottom,
                    modifier = Modifier.size(48.dp).border(1.dp, T3Colors.Border, CircleShape),
                    shape = CircleShape,
                    containerColor = T3Colors.SurfaceElevated,
                    contentColor = T3Colors.Accent,
                ) {
                    Icon(Icons.Outlined.ArrowDownward, stringResource(R.string.thread_jump_to_bottom))
                }
            }
        },
        bottomBar = {
            Column {
                NextNeedsYou(home.sidebar, key, onOpenThread) {
                    val suggestion = remember(thread?.sidebar?.suggestionJson) {
                        ThreadSuggestion.parse(thread?.sidebar?.suggestionJson)
                    }
                    // A sent draft shows in the outbox or the conversation before the server clears this.
                    if (suggestion != null && suggestion.drafts.indices.map(suggestion::messageId).none { id ->
                            id in timeline.userMessageIds || outbox.any { it.messageId == id }
                        }
                    ) {
                        ThreadSuggestionCard(
                            suggestion = suggestion,
                            onDiscuss = ::discuss,
                            enabled = canSendHere && !actions.isResponding(key, suggestion.id),
                            // A message sent past the thread's own request would leave it unanswered.
                            // A secret or link card is not one: it has its own answer, and the server lets a message by.
                            waitsFor = when (thread?.pendingRequestKind.takeIf { thread?.hasPendingRequest == true }) {
                                null, "auth_refresh", "user_only" -> null
                                "user_input" -> R.string.suggestion_answer_question
                                else -> R.string.suggestion_answer_approval
                            },
                            hasDraft = composerValue.text.isNotBlank(),
                            onSend = { index ->
                                val mode = if (isLive) activeDispatchMode else "start_immediately"
                                val target = steerTargetRunId
                                actions.respond(key, suggestion.id, sendFailure) {
                                    syncManager.sendMessage(
                                        envId = envId,
                                        threadId = threadId,
                                        text = suggestion.drafts[index].text,
                                        dispatchMode = mode,
                                        targetRunId = target.takeIf { mode == "steer_active" },
                                        messageId = suggestion.messageId(index),
                                    )
                                }
                            },
                            onEdit = { text -> actions.edit(key, TextFieldValue(text, TextRange(text.length))) },
                            onDismiss = {
                                actions.respond(key, suggestion.id, dismissFailure) {
                                    syncManager.dismissSuggestion(envId, threadId, suggestion.id)
                                }
                            },
                        )
                    }
                }
                ThreadComposerBar(
                    thread = thread,
                    isLive = isLive,
                    audio = audio,
                    audioModel = audioModel,
                    sendingAudio = sendingAudio,
                    value = composerValue,
                    onValueChange = { actions.edit(key, it) },
                    sendingText = actions.isSending(key),
                    canSendHere = canSendHere,
                    skills = mergedCatalog.skills,
                    slashCommands = mergedCatalog.slashCommands,
                    catalogLoading = catalogLoading || mergedCatalog.slashCommandsPending,
                    activeDispatchMode = activeDispatchMode,
                    replacesQuestion = blockingQuestionId != null,
                    canSteer = availableTarget != null,
                    onToggleDispatchMode = { actions.toggleDispatch(key) },
                    onOpenModelPicker = { showModelSheet = true },
                    onOpenModePicker = { showModeSheet = true },
                    canStop = canSendHere && syncStatus == null && !stopping && runtime.interruptTargetRunId != null,
                    onStop = {
                        val runId = runtime.interruptTargetRunId ?: return@ThreadComposerBar
                        actions.perform("Could not confirm Stop. Check the current run.") {
                            syncManager.stopRun(envId, threadId, runId)
                        }
                    },
                    onSend = {
                        if (!canSendHere || actions.isSending(key) || sendingAudio || !audio.canSubmit(audioModel)) return@ThreadComposerBar
                        val textToSend = composerValue.text.trim()
                        val recording = audio.prompt
                        if (recording != null) {
                            audio.stop()
                            sendingAudio = true
                            val options = thread?.modelOptionsJson
                            val appContext = context.applicationContext
                            draft.viewModelScope.launch {
                                try {
                                    val queuedOffline = syncManager.sendAudio(envId, threadId, textToSend, options, recording)
                                    if (queuedOffline) Toast.makeText(appContext, R.string.audio_queued, Toast.LENGTH_LONG).show()
                                    if (actions.value(key).text == composerValue.text) actions.edit(key, TextFieldValue())
                                    audio.discard()
                                } catch (err: Exception) {
                                    ensureActive()
                                    val message = (err as? RpcFailureException)?.message
                                        ?: appContext.getString(R.string.audio_send_failed)
                                    Toast.makeText(appContext, message, Toast.LENGTH_LONG).show()
                                } finally {
                                    sendingAudio = false
                                }
                            }
                            return@ThreadComposerBar
                        }
                        if (textToSend.isEmpty()) return@ThreadComposerBar
                        val mode = if (isLive) activeDispatchMode else "start_immediately"
                        val target = steerTargetRunId
                        val replacedQuestion = blockingQuestionId.takeIf { mode == "steer_active" }
                        actions.send(key, replacedQuestion) { text ->
                            syncManager.sendMessage(
                                envId = envId,
                                threadId = threadId,
                                text = text,
                                dispatchMode = mode,
                                targetRunId = target,
                                insteadOfAnswering = replacedQuestion,
                            )
                        }
                    },
                )
            }
        },
    ) { innerPadding ->
        ThreadTimelineList(
            state = listState,
            modifier = Modifier
                .fillMaxSize()
                .nestedScroll(scroll)
                .padding(innerPadding),
            canSettle = canSettle,
            settling = actions.isSettling(key),
            onSettle = { settle() },
        ) {
            if (historyCursor != null) {
                item(key = "older") {
                    TextButton(
                        enabled = historyPage != HistoryPage.Loading,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = ::loadHistory,
                    ) {
                        Text(when (historyPage) {
                            HistoryPage.Loading -> "Loading earlier messages…"
                            HistoryPage.Failed -> "Couldn’t load earlier messages · Retry"
                            else -> "Load earlier messages"
                        })
                    }
                }
            }
            if (displayEntries.isEmpty() && pendingRequests.isEmpty() && userCardId == null && outbox.isEmpty()) {
                item(key = "empty") {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 40.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = if (thread?.lastSyncedSequence == null) "Syncing thread…" else "No messages yet",
                            color = T3Colors.Muted,
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                }
            }

            items(items = displayEntries, key = { it.key }) { entry ->
                when (entry) {
                    is TimelineDisplayEntry.Single -> {
                        val row = entry.item
                        val history = if (row.type == "system_notice") remember(row.detailJson) {
                            SuggestionHistory.parse(row.detailJson)
                        } else null
                        if (history != null) SuggestionHistoryRow(history, ::discuss)
                        else TimelineItemRow(row, scroll, syncManager::commandOutput)
                        val runId = row.detailJson
                        if (row.isQueuedPrompt && !runId.isNullOrBlank()) {
                            val actionKey = "queue:$runId"
                            QueuedPromptActions(
                                firstHeld = timeline.firstHeldRunId == runId,
                                running = runtime.interruptTargetRunId != null,
                                enabled = syncStatus == null && canSendHere && !actions.isResponding(key, actionKey),
                                onChange = { start ->
                                    actions.respond(key, actionKey, "Could not confirm the change to the queue.") {
                                        syncManager.updateQueuedRun(envId, threadId, runId, start)
                                    }
                                },
                            )
                        }
                    }
                    is TimelineDisplayEntry.WorkGroup -> WorkGroupCard(entry, scroll, syncManager::commandOutput)
                }
            }

            if (userCardId != null) {
                item(key = "card:$userCardId") {
                    UserRequestCard(
                        key, userCardId, env?.label ?: envId,
                        canSendHere && syncStatus == null && envId in currentLists, syncManager, actions,
                    )
                }
            }

            items(items = pendingRequests, key = { "req:${it.requestId}" }) { req ->
                val reply = queued.firstOrNull { it.answer?.requestId == req.requestId }
                if (reply != null) {
                    OutboxMessageCard(reply, null, onRetry = null, onCancel = { cancelQueued(reply) })
                    return@items
                }
                fun submit(action: suspend () -> Unit) {
                    actions.respond(key, req.requestId) {
                        try {
                            action()
                        } catch (error: Exception) {
                            syncManager.reloadThread(envId, threadId)
                            throw error
                        }
                    }
                }
                PendingRequestCard(
                    request = req,
                    current = syncStatus == null && canSendHere,
                    canSend = canSendHere,
                    submitting = actions.isResponding(key, req.requestId),
                    questionDraft = { actions.questionDraft(key, req.requestId, it) },
                    onDismissQuestion = {
                        submit {
                            syncManager.dismissUserInput(envId, threadId, req.requestId)
                            actions.returnAnswers(key, req.requestId)
                        }
                    },
                    onReload = { syncManager.reloadThread(envId, threadId) },
                    onApprove = { decision ->
                        submit { syncManager.respondApproval(envId, threadId, req.requestId, decision) }
                    },
                    onAnswerQuestions = { answers ->
                        submit { syncManager.respondUserInput(req, answers) }
                    },
                )
            }

            items(items = outbox, key = { "outbox:${it.commandId}" }) { entry ->
                OutboxMessageCard(
                    entry = entry,
                    runningRunId = availableTarget,
                    onRetry = { asFollowUp ->
                        actions.perform("Could not retry the message.") {
                            syncManager.retryOutboxMessage(entry, asFollowUp)
                        }
                    },
                    onCancel = { cancelQueued(entry) },
                )
            }
            // Target the space after the final row, even when that row is taller than the screen.
            item { Spacer(Modifier) }
        }
    }

    if (showResumeMirrorDialog && sourceIdentifier != null) {
        ResumeFromMirrorDialog(
            syncManager = syncManager,
            sourceLabel = env?.label ?: envId.removePrefix("t3link:"),
            sourceIdentifier = sourceIdentifier,
            sourceThreadId = threadId,
            candidates = otherOnlineEnvs,
            allProjects = allProjects,
            onSuccess = { targetEnv, result ->
                showResumeMirrorDialog = false
                val detail = if (result.bundleApplied) " (git work restored)" else ""
                Toast.makeText(
                    context,
                    "Resumed on ${targetEnv.label}$detail",
                    Toast.LENGTH_SHORT,
                ).show()
                onOpenThread(targetEnv.id, result.threadId)
            },
            onDismiss = { showResumeMirrorDialog = false },
        )
    }

    if (showRenameDialog) {
        var draftTitle by remember(thread?.title) { mutableStateOf(thread?.title.orEmpty()) }
        AlertDialog(
            onDismissRequest = { showRenameDialog = false },
            containerColor = T3Colors.SurfaceElevated,
            title = { Text("Rename thread") },
            text = {
                OutlinedTextField(
                    value = draftTitle,
                    onValueChange = { draftTitle = it },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        showRenameDialog = false
                        actions.perform("Could not confirm the new title.") {
                            syncManager.renameThread(envId, threadId, draftTitle)
                        }
                    },
                ) {
                    Text("Save", color = T3Colors.Accent)
                }
            },
            dismissButton = {
                TextButton(onClick = { showRenameDialog = false }) {
                    Text("Cancel", color = T3Colors.Muted)
                }
            },
        )
    }

    if (showModelSheet) {
        ModelPickerSheet(
            providers = providers,
            currentInstanceId = thread?.providerInstanceId.orEmpty(),
            currentModel = thread?.model.orEmpty(),
            onSelect = { instanceId, model, effort ->
                showModelSheet = false
                actions.perform("Could not confirm the model change.") {
                    syncManager.setModelSelection(envId, threadId, instanceId, model, effort)
                }
            },
            onDismiss = { showModelSheet = false },
        )
    }

    if (showPrSheet && !thread?.linkedPrUrl.isNullOrBlank()) {
        PullRequestSheet(
            envId = envId,
            prUrl = thread!!.linkedPrUrl!!,
            prNumber = thread?.linkedPrNumber,
            threadId = threadId,
            syncManager = syncManager,
            onDismiss = { showPrSheet = false },
        )
    }

    if (showModeSheet) {
        ModePickerSheet(
            currentRuntimeMode = thread?.runtimeMode ?: "auto",
            currentInteractionMode = thread?.interactionMode ?: "default",
            onSelectRuntimeMode = { mode ->
                actions.perform("Could not confirm the runtime mode.") {
                    syncManager.setRuntimeMode(envId, threadId, mode)
                }
            },
            onSelectInteractionMode = { mode ->
                actions.perform("Could not confirm the interaction mode.") {
                    syncManager.setInteractionMode(envId, threadId, mode)
                }
            },
            onDismiss = { showModeSheet = false },
        )
    }
}

private enum class HistoryPage { Ready, Loading, Failed }

private val WORK_GROUP_TYPES = setOf(
    "reasoning",
    "command_execution",
    "file_change",
    "file_search",
    "web_search",
    "dynamic_tool",
    "checkpoint",
)

internal sealed interface TimelineDisplayEntry {
    val key: String

    data class Single(val item: ThreadItemEntity) : TimelineDisplayEntry {
        override val key: String get() = item.itemId
    }

    data class WorkGroup(val items: List<ThreadItemEntity>) : TimelineDisplayEntry {
        override val key: String get() = "work:${items.first().itemId}"
    }
}

// Prepending tool calls can put the first visible step inside a different group.
internal fun List<TimelineDisplayEntry>.indexOfHistoryAnchor(key: Any): Int {
    val stepId = (key as? String)?.removePrefix("work:") ?: return -1
    return indexOfFirst { entry ->
        entry.key == key || when (entry) {
            is TimelineDisplayEntry.Single -> entry.item.itemId == stepId
            is TimelineDisplayEntry.WorkGroup -> entry.items.any { it.itemId == stepId }
        }
    }
}

internal data class ThreadTimeline(
    val entries: List<TimelineDisplayEntry> = emptyList(),
    val userMessageIds: Set<String> = emptySet(),
    val pendingRequests: List<PendingRequestEntity> = emptyList(),
    val firstHeldRunId: String? = null,
    val stopping: Set<String> = emptySet(),
    val compacting: Set<String> = emptySet(),
) {
    // The server can echo an accepted message before the command reply removes its outbox card.
    fun unconfirmed(queued: List<OutboxEntity>) = queued.filterNot { it.messageId in userMessageIds }
}

private fun ThreadItemEntity.userMessageId(): String? {
    if (type != "user_message") return null
    if (itemId.startsWith("msg:")) return itemId.removePrefix("msg:")
    // Older Android caches used the server's URI-escaped turn item ID for the second copy.
    if (!itemId.startsWith("turn-item:message:")) return null
    return runCatching { URLDecoder.decode(itemId.removePrefix("turn-item:message:"), "UTF-8") }.getOrNull()
}

internal fun groupTimelineItems(
    items: List<ThreadItemEntity>,
    pendingRequests: List<PendingRequestEntity> = emptyList(),
): ThreadTimeline {
    val activeItems = pendingRequests.mapNotNullTo(mutableSetOf()) {
        T3ProtocolParser.requestItemId(it.payloadJson)
    }
    val result = mutableListOf<TimelineDisplayEntry>()
    val userEntries = mutableMapOf<String, Int>()
    val queued = mutableListOf<ThreadItemEntity>()
    val workBuf = mutableListOf<ThreadItemEntity>()
    val stopping = mutableSetOf<String>()
    val compacting = mutableSetOf<String>()

    fun flushWork() {
        if (workBuf.isEmpty()) return
        if (workBuf.size == 1) {
            result.add(TimelineDisplayEntry.Single(workBuf[0]))
        } else {
            result.add(TimelineDisplayEntry.WorkGroup(workBuf.toList()))
        }
        workBuf.clear()
    }

    for (item in items) {
        if (item.type == "run_interrupt_request") {
            if (item.status != "cancelled") item.detailJson?.let(stopping::add)
            continue
        }
        if (item.type == "compaction" && item.status == "running") item.detailJson?.let(compacting::add)
        if (item.isQueuedPrompt) {
            if (item.text.isNotBlank() || item.title != null) queued.add(item)
            continue
        }
        if (item.type == "assistant_message" && item.status == "cancelled" && item.text.isEmpty()) continue
        if (item.itemId in activeItems && (item.type == "user_input_request" || item.type == "approval_request")) continue
        if (item.type in WORK_GROUP_TYPES) {
            workBuf.add(item)
            // Expanded groups compose every step at once. Keep long runs scrollable in chunks.
            if (workBuf.size == 12) flushWork()
        } else {
            val messageId = item.userMessageId()
            val index = userEntries[messageId]
            if (index != null) {
                val previous = (result[index] as TimelineDisplayEntry.Single).item
                if (previous.text.isEmpty()) result[index] = TimelineDisplayEntry.Single(item)
                continue
            }
            flushWork()
            if (messageId != null) userEntries[messageId] = result.size
            result.add(TimelineDisplayEntry.Single(item))
        }
    }
    flushWork()
    // Queued ordinals are delivery positions, independent of the conversation's turn ordinals.
    var firstHeldRunId: String? = null
    for (item in queued) {
        val messageId = item.userMessageId() ?: continue
        if (messageId in userEntries) continue
        if (firstHeldRunId == null && item.status == "held") firstHeldRunId = item.detailJson
        userEntries[messageId] = result.size
        result.add(TimelineDisplayEntry.Single(item))
    }
    return ThreadTimeline(
        result, userEntries.keys, pendingRequests, firstHeldRunId,
        stopping, compacting,
    )
}

@Composable
internal fun WorkGroupCard(
    group: TimelineDisplayEntry.WorkGroup,
    scroll: ThreadScrollState,
    loadOutput: suspend (ThreadItemEntity) -> String?,
) {
    val steps = group.items
    val expanded = scroll.isExpanded(group.key) ?: steps.any { scroll.isExpanded(it.itemId) == true }
    val anyStreaming = steps.any { it.streaming }
    val summary = remember(steps) {
        val last = steps.lastOrNull { !it.title.isNullOrBlank() }?.title
        val countLabel = "${steps.size} steps"
        if (!last.isNullOrBlank()) "Worked · $countLabel · $last" else "Worked · $countLabel"
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(T3Colors.Surface)
            .border(1.dp, T3Colors.Border, RoundedCornerShape(10.dp))
            .clickable { scroll.setExpanded(group.key, !expanded) }
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                modifier = Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(if (anyStreaming) T3Colors.Accent else T3Colors.Subtle),
                )
                Text(
                    text = summary,
                    style = MaterialTheme.typography.labelMedium,
                    color = T3Colors.Muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Icon(
                imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                contentDescription = null,
                tint = T3Colors.Subtle,
                modifier = Modifier.size(16.dp),
            )
        }
        if (expanded) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                for (step in steps) {
                    CollapsibleWorkCard(step, scroll, loadOutput, group.key)
                }
            }
        }
    }
}

@Composable
private fun QueuedPromptActions(
    firstHeld: Boolean, running: Boolean, enabled: Boolean, onChange: (start: Boolean) -> Unit,
) {
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        if (firstHeld) {
            Text("Sending a new message also resumes the queue.", style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
        }
        Row {
            TextButton(onClick = { onChange(false) }, enabled = enabled) { Text("Cancel message") }
            if (firstHeld && !running) {
                TextButton(onClick = { onChange(true) }, enabled = enabled) { Text("Resume queue") }
            }
        }
    }
}

@Composable
private fun TimelineItemRow(
    item: ThreadItemEntity,
    scroll: ThreadScrollState,
    loadOutput: suspend (ThreadItemEntity) -> String?,
) {
    val context = LocalContext.current
    when (item.type) {
        "user_message" -> {
            Column(
                modifier = Modifier.fillMaxWidth(),
                horizontalAlignment = Alignment.End,
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth(0.90f)
                        .clip(RoundedCornerShape(14.dp))
                        .background(T3Colors.SurfaceElevated)
                        .border(1.dp, T3Colors.Border, RoundedCornerShape(14.dp))
                        .padding(horizontal = 13.dp, vertical = 10.dp),
                ) {
                    if (item.isQueuedPrompt) {
                        val label = if (item.status == "held") R.string.thread_paused else R.string.thread_queued
                        Text(stringResource(label), style = MaterialTheme.typography.labelMedium, color = T3Colors.Accent)
                    }
                    item.title?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = T3Colors.Accent) }
                    if (item.text.isNotBlank()) {
                        SelectionContainer {
                            Text(
                                text = item.text,
                                style = MaterialTheme.typography.bodyLarge,
                                color = T3Colors.Foreground,
                            )
                        }
                    }
                    item.recordingTranscripts?.forEach { transcript ->
                        var expanded by remember(item.itemId, transcript.attachmentId) { mutableStateOf(false) }
                        TextButton(onClick = { expanded = !expanded }) {
                            val action = stringResource(
                                if (expanded) R.string.thread_hide_transcript else R.string.thread_show_transcript,
                            )
                            Text(transcript.label?.let { "$action · $it" } ?: action)
                        }
                        if (expanded) {
                            SelectionContainer {
                                Text(transcript.text, style = MaterialTheme.typography.bodyLarge, color = T3Colors.Foreground)
                            }
                        }
                    }
                }
                if (item.text.isNotBlank()) {
                    IconButton(
                        onClick = { copyToClipboard(context, "message", item.text) },
                        modifier = Modifier.size(28.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.ContentCopy,
                            contentDescription = "Copy message",
                            tint = T3Colors.Subtle,
                            modifier = Modifier.size(15.dp),
                        )
                    }
                }
            }
        }

        "assistant_message", "proposed_plan" -> {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 2.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                val heading = when {
                    item.type == "proposed_plan" -> "PROPOSED PLAN"
                    item.title == "async" || item.title == "commentary" -> stringResource(R.string.thread_agent_update)
                    item.title == "partial_answer" -> stringResource(R.string.thread_partial_answer)
                    else -> null
                }
                if (heading != null) {
                    Text(
                        text = heading,
                        style = MaterialTheme.typography.labelSmall,
                        color = T3Colors.Accent,
                    )
                }
                MarkdownText(markdown = item.text)
                if (item.streaming) {
                    Text(
                        text = "Streaming…",
                        style = MaterialTheme.typography.labelSmall,
                        color = T3Colors.Accent,
                    )
                } else if (item.text.isNotBlank()) {
                    IconButton(
                        onClick = { copyToClipboard(context, "message", item.text) },
                        modifier = Modifier.size(28.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.ContentCopy,
                            contentDescription = "Copy message",
                            tint = T3Colors.Subtle,
                            modifier = Modifier.size(15.dp),
                        )
                    }
                }
            }
        }

        "notification" -> if (item.text.isNotBlank()) {
            CollapsibleWorkCard(item, scroll, loadOutput)
        } else {
            Text(item.title.orEmpty(), style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
        }

        "reasoning", "command_execution", "file_change", "file_search", "web_search",
        "dynamic_tool", "subagent", "todo_list", "checkpoint" -> {
            CollapsibleWorkCard(item, scroll, loadOutput)
        }

        "error" -> {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(T3Colors.DestructiveSurface)
                    .border(1.dp, T3Colors.Destructive.copy(alpha = 0.45f), RoundedCornerShape(10.dp))
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text("Error", style = MaterialTheme.typography.labelMedium, color = T3Colors.Destructive)
                    if (item.text.isNotBlank()) {
                        IconButton(
                            onClick = { copyToClipboard(context, "error", item.text) },
                            modifier = Modifier.size(24.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.ContentCopy,
                                contentDescription = "Copy error",
                                tint = T3Colors.Muted,
                                modifier = Modifier.size(14.dp),
                            )
                        }
                    }
                }
                SelectionContainer {
                    Text(item.text, style = MaterialTheme.typography.bodySmall, color = T3Colors.Foreground)
                }
            }
        }

        else -> {
            if (item.text.isNotBlank() || !item.title.isNullOrBlank()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .background(T3Colors.Surface)
                        .padding(horizontal = 10.dp, vertical = 7.dp),
                ) {
                    Text(
                        text = item.title ?: item.type,
                        style = MaterialTheme.typography.labelSmall,
                        color = T3Colors.Muted,
                    )
                    if (item.text.isNotBlank()) {
                        Text(
                            text = item.text,
                            style = MaterialTheme.typography.bodySmall,
                            color = T3Colors.Muted,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun CollapsibleWorkCard(
    item: ThreadItemEntity,
    scroll: ThreadScrollState,
    loadOutput: suspend (ThreadItemEntity) -> String?,
    groupKey: String? = null,
) {
    val expanded = scroll.isExpanded(item.itemId) ?: (item.type == "todo_list")
    val report = item.type == "subagent" || item.type == "notification"
    val command = item.type == "command_execution"
    val toggle = Modifier.clickable {
        scroll.setExpanded(item.itemId, !expanded, hasContent = command || item.text.isNotBlank(), groupKey = groupKey)
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(T3Colors.Surface)
            .border(1.dp, T3Colors.Border, RoundedCornerShape(10.dp))
            .then(if (report || command) Modifier else toggle),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (report || command) toggle else Modifier)
                .padding(horizontal = 11.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                modifier = Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (item.streaming) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(T3Colors.Accent),
                    )
                }
                Text(
                    text = item.title ?: item.type.replace('_', ' '),
                    style = MaterialTheme.typography.labelMedium,
                    fontFamily = if (command || item.type == "file_change") {
                        FontFamily.Monospace
                    } else {
                        FontFamily.SansSerif
                    },
                    color = T3Colors.Muted,
                    maxLines = if (report || (command && expanded)) Int.MAX_VALUE else 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Icon(
                imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                contentDescription = null,
                tint = T3Colors.Subtle,
                modifier = Modifier.size(16.dp),
            )
        }
        if (expanded && (command || item.text.isNotBlank())) {
            val body = Modifier.padding(start = 11.dp, end = 11.dp, bottom = 8.dp)
            if (command) {
                // Refresh on completion without fetching on every streamed update.
                val revision = item.updatedAt.takeUnless { item.streaming }
                key(item.environmentId, item.threadId, item.itemId, item.detailJson, revision) {
                    CommandOutput(item, body, loadOutput)
                }
                return@Column
            }
            if (report) {
                MarkdownText(markdown = item.text, modifier = body)
                return@Column
            }
            Text(
                text = item.text.take(4000),
                modifier = body,
                style = MaterialTheme.typography.bodySmall,
                fontFamily = if (item.type == "file_change") {
                    FontFamily.Monospace
                } else {
                    FontFamily.SansSerif
                },
                color = T3Colors.Foreground.copy(alpha = 0.85f),
            )
        }
    }
}

@Composable
private fun CommandOutput(
    item: ThreadItemEntity,
    modifier: Modifier,
    loadOutput: suspend (ThreadItemEntity) -> String?,
) {
    val unavailable = stringResource(R.string.thread_output_unavailable)
    var fetched by remember { mutableStateOf<String?>(null) }
    if (item.detailJson != null && item.text.isBlank()) {
        LaunchedEffect(Unit) { fetched = loadOutput(item) ?: unavailable }
    }
    val output = when {
        item.text.isNotBlank() || item.detailJson == null -> item.text
        else -> fetched ?: stringResource(R.string.thread_output_loading)
    }
    val pageSize = 4000
    var offset by remember(output) { mutableIntStateOf(0) }
    fun boundary(index: Int) = when {
        index >= output.length -> output.length
        index > 0 && output[index].isLowSurrogate() -> index - 1
        else -> index
    }
    Column(modifier = modifier) {
        SelectionContainer {
            Text(
                text = if (output.isBlank()) stringResource(R.string.thread_no_output)
                    else output.substring(boundary(offset), boundary(offset + pageSize)),
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                color = T3Colors.Foreground.copy(alpha = 0.85f),
            )
        }
        if (output.length > pageSize) {
            Row {
                TextButton(enabled = offset > 0, onClick = { offset -= pageSize }) {
                    Text(stringResource(R.string.thread_output_previous))
                }
                TextButton(enabled = offset + pageSize < output.length, onClick = { offset += pageSize }) {
                    Text(stringResource(R.string.thread_output_next))
                }
            }
        }
    }
}

@Composable
internal fun PendingRequestCard(
    request: PendingRequestEntity,
    submitting: Boolean,
    onDismissQuestion: () -> Unit,
    onReload: () -> Unit,
    onApprove: (decision: String) -> Unit,
    onAnswerQuestions: (JsonObject) -> Unit,
    questionDraft: (List<UserQuestion>) -> QuestionDraft = ::QuestionDraft,
    current: Boolean = true,
    canSend: Boolean = true,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(T3Colors.WarningSurface)
            .border(1.dp, T3Colors.Warning.copy(alpha = 0.6f), RoundedCornerShape(12.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = request.title,
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.titleSmall,
                color = T3Colors.Warning,
                fontWeight = FontWeight.SemiBold,
            )
            val dismissible = remember(request.kind, request.payloadJson) {
                request.kind == "user_input" && T3ProtocolParser.canDismissQuestion(request.payloadJson)
            }
            if (dismissible) {
                TextButton(enabled = current && !submitting, onClick = onDismissQuestion) {
                    Text(stringResource(R.string.thread_dismiss_question))
                }
            }
        }
        if (!canSend) {
            Text("Server unavailable", color = T3Colors.Warning, style = MaterialTheme.typography.bodySmall)
        } else if (!current) {
            Text(
                if (request.kind == "user_input") "This question may be out of date. Your answer will wait until the server confirms the question is still open."
                else "Sync this conversation before reviewing the request.",
                color = T3Colors.Warning, style = MaterialTheme.typography.bodySmall,
            )
            TextButton(onClick = onReload) { Text("Sync now") }
        }
        if (!request.prompt.isNullOrBlank()) {
            SelectionContainer {
                Text(
                    text = request.prompt,
                    style = MaterialTheme.typography.bodyMedium,
                    color = T3Colors.Foreground,
                )
            }
        }
        if (!request.reason.isNullOrBlank()) {
            SelectionContainer {
                Text(
                    text = request.reason,
                    style = MaterialTheme.typography.bodySmall,
                    color = T3Colors.Muted,
                )
            }
        }

        if (request.kind == "user_input") {
            val questions = remember(request.payloadJson) {
                T3ProtocolParser.parseQuestionsFromPayload(request.payloadJson)
            }
            if (questions.isEmpty()) {
                Text("Question details haven’t arrived yet.", color = T3Colors.Muted)
                TextButton(onClick = onReload) { Text("Reload question") }
                return@Column
            }
            val draft = remember(request.environmentId, request.threadId, request.requestId, questions) { questionDraft(questions) }
            var choices by draft.choices
            var custom by draft.custom
            val answers = T3Commands.userInputAnswers(questions, choices, custom)
            for (q in questions) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(q.question, style = MaterialTheme.typography.bodyMedium, color = T3Colors.Foreground)
                    if (q.multiSelect) {
                        Text("Select all that apply", style = MaterialTheme.typography.labelSmall, color = T3Colors.Muted)
                    }
                    val picked = choices[q.id].orEmpty()
                    for (opt in q.options) {
                        val value = opt.value ?: opt.label
                        val selected = value in picked
                        OutlinedButton(
                            onClick = {
                                val next = when {
                                    selected -> picked - value
                                    q.multiSelect -> picked + value
                                    else -> listOf(value)
                                }
                                choices = choices + (q.id to next)
                                custom = custom - q.id
                            },
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(10.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                            colors = ButtonDefaults.outlinedButtonColors(
                                containerColor = if (selected) T3Colors.AccentSurface else Color.Transparent,
                                contentColor = if (selected) T3Colors.Accent else T3Colors.Foreground,
                            ),
                        ) {
                            Column(modifier = Modifier.fillMaxWidth()) {
                                Text(opt.label, fontWeight = FontWeight.Medium)
                                if (opt.description.isNotBlank() && opt.description.trim() != opt.label.trim()) {
                                    Text(opt.description, style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
                                }
                            }
                        }
                    }
                    if (q.allowCustomAnswer) {
                        OutlinedTextField(
                            value = custom[q.id].orEmpty(),
                            onValueChange = {
                                custom = custom + (q.id to it)
                                if (it.isNotBlank()) choices = choices - q.id
                            },
                            placeholder = { Text("Custom answer…") },
                            maxLines = 5,
                            modifier = Modifier.fillMaxWidth().semantics(mergeDescendants = true) { contentDescription = "Custom answer" },
                        )
                    }
                }
            }
            Button(
                onClick = { if (answers != null) onAnswerQuestions(answers) },
                enabled = canSend && !submitting && answers != null,
                shape = RoundedCornerShape(10.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = T3Colors.Accent,
                    contentColor = Color(0xFF042016),
                ),
            ) {
                Text(if (current || !canSend) "Submit Answer" else "Queue answer")
            }
        } else {
            val options = remember(request.payloadJson) { T3ProtocolParser.approvalOptions(request.payloadJson) }
            if (options.isEmpty()) {
                Text("Approval details are unavailable. Reload or review this request on the web or desktop.")
                TextButton(onClick = onReload) { Text("Reload approval") }
            }
            for (option in options) {
                if (option.warning != null) {
                    Text(option.warning, color = T3Colors.Warning, style = MaterialTheme.typography.bodySmall)
                }
                OutlinedButton(
                    onClick = { onApprove(option.decision) },
                    enabled = current && !submitting,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        option.label,
                        color = when (option.decision) {
                            "accept" -> T3Colors.Accent
                            "decline" -> T3Colors.Destructive
                            else -> T3Colors.Foreground
                        },
                    )
                }
            }
        }
    }
}

@Composable
internal fun OutboxMessageCard(
    entry: OutboxEntity,
    runningRunId: String?,
    onRetry: ((asFollowUp: Boolean) -> Unit)?,
    onCancel: () -> Unit,
) {
    val context = LocalContext.current
    val refused = entry.status == "rejected" || entry.status == "refused"
    val failed = refused || entry.status == "failed"
    val asFollowUp = refused && entry.dispatchMode == "steer_active" &&
        (runningRunId == null || entry.targetRunId != runningRunId)
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
        Column(
            modifier = Modifier
                .fillMaxWidth(0.90f)
                .clip(RoundedCornerShape(14.dp))
                .background(T3Colors.SurfaceElevated.copy(alpha = 0.7f))
                .border(
                    1.dp,
                    if (failed) T3Colors.Destructive else T3Colors.Accent.copy(alpha = 0.4f),
                    RoundedCornerShape(14.dp),
                )
                .padding(horizontal = 13.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            entry.answer?.let {
                Text(it.questions.joinToString("\n") { q -> q.question },
                    style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
            }
            SelectionContainer {
                Text(entry.text, style = MaterialTheme.typography.bodyLarge, color = T3Colors.Foreground)
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
                modifier = Modifier.fillMaxWidth(),
            ) {
                // The container drops a weight given to it, and a long reason would push the buttons out.
                Box(Modifier.weight(1f)) {
                    SelectionContainer {
                        Text(
                            text = when (entry.status) {
                                "sending" -> "Waiting for delivery confirmation…"
                                "queued" -> "Handed off for delivery. Waiting for confirmation."
                                "confirming" -> "Delivery unconfirmed. Retrying automatically."
                                "failed" -> "Delivery unconfirmed. ${entry.error.orEmpty()}"
                                "rejected", "refused" -> entry.error ?: "The server rejected this message."
                                else -> "Queued on this phone"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = if (failed) T3Colors.Destructive else T3Colors.Muted,
                        )
                    }
                }
                if (entry.text.isNotBlank()) {
                    IconButton(
                        onClick = { copyToClipboard(context, "message", entry.text) },
                        modifier = Modifier.size(28.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.ContentCopy,
                            contentDescription = "Copy message",
                            tint = T3Colors.Muted,
                            modifier = Modifier.size(15.dp),
                        )
                    }
                }
                if (entry.status == "pending" && entry.error == null) {
                    TextButton(onClick = onCancel) {
                        Text(if (entry.answer == null) "Cancel message" else "Cancel answer")
                    }
                } else if (refused && entry.answer != null) {
                    TextButton(onClick = onCancel) { Text("Discard") }
                } else if (refused) {
                    IconButton(onClick = onCancel) {
                        Icon(Icons.Outlined.Delete, "Discard", tint = T3Colors.Muted, modifier = Modifier.size(18.dp))
                    }
                }
            }
            if (failed && entry.answer == null && onRetry != null) {
                TextButton(onClick = { onRetry(asFollowUp) }) {
                    Text(if (asFollowUp) "Send as follow-up" else "Retry")
                }
            }
            if (entry.status == "failed") {
                TextButton(onClick = onCancel) { Text("Remove local copy only") }
            }
            if (entry.status == "confirming" || entry.status == "queued") {
                Text(
                    if (entry.status == "queued") "The relay may still deliver this even if you stop retrying."
                    else "The server may already have received this.",
                    style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted,
                )
                TextButton(onClick = onCancel) { Text("Stop retrying on this phone") }
            }
        }
    }
}

@Composable
private fun ThreadComposerBar(
    thread: ThreadEntity?,
    isLive: Boolean,
    audio: ComposerAudio,
    audioModel: AudioModel?,
    sendingAudio: Boolean,
    sendingText: Boolean,
    canSendHere: Boolean,
    value: TextFieldValue,
    onValueChange: (TextFieldValue) -> Unit,
    skills: List<ProviderSkillOption>,
    slashCommands: List<ProviderSlashCommandOption>,
    catalogLoading: Boolean,
    activeDispatchMode: String,
    replacesQuestion: Boolean,
    canSteer: Boolean,
    onToggleDispatchMode: () -> Unit,
    onOpenModelPicker: () -> Unit,
    onOpenModePicker: () -> Unit,
    canStop: Boolean,
    onStop: () -> Unit,
    onSend: () -> Unit,
) {
    val activeTrigger = remember(value.text, value.selection) {
        if (value.selection.collapsed) {
            ComposerCompletionLogic.detectTrigger(value.text, value.selection.start)
        } else {
            null
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(T3Colors.Surface)
            .navigationBarsPadding()
            .imePadding(),
    ) {
        HorizontalDivider(color = T3Colors.Border)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
        // Model / Mode controls bar (desktop-style quick pills)
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            val modelLabel = thread?.model?.takeIf { it.isNotBlank() } ?: "Select model"
            PillButton(text = modelLabel, enabled = !audio.recording && !sendingAudio, onClick = onOpenModelPicker)
            val modeLabel = buildString {
                append(thread?.runtimeMode ?: "full-access")
                if (thread?.interactionMode == "plan") append(" · plan")
            }
            PillButton(text = modeLabel, enabled = !audio.recording && !sendingAudio, onClick = onOpenModePicker)
            Spacer(Modifier.weight(1f))
            if (isLive) {
                PillButton(
                    text = if (audio.hasAudio) stringResource(R.string.audio_queue)
                        else if (activeDispatchMode == "steer_active") "Steer" else "Queue",
                    enabled = !audio.hasAudio && canSteer,
                    accent = true,
                    onClick = onToggleDispatchMode,
                )
                IconButton(onClick = onStop, enabled = canStop, modifier = Modifier.size(36.dp)) {
                    Icon(
                        imageVector = Icons.Outlined.StopCircle,
                        contentDescription = "Stop run",
                        tint = if (canStop) T3Colors.Destructive else T3Colors.Muted,
                        modifier = Modifier.size(22.dp),
                    )
                }
            }
        }

        if (activeTrigger != null && !sendingAudio) {
            ComposerCompletionPanel(
                trigger = activeTrigger,
                skills = skills,
                slashCommands = slashCommands,
                isLoading = catalogLoading,
                onSelect = { item ->
                    onValueChange(ComposerCompletionLogic.applyCompletion(value, activeTrigger, item))
                },
            )
        }

        AudioPreview(audio, audioModel, sendingAudio)
        // The placeholder says so too, but typing hides it.
        if (replacesQuestion && activeDispatchMode == "steer_active" && !audio.hasAudio && value.text.isNotBlank()) {
            Text(
                stringResource(R.string.thread_steer_closes_question),
                color = T3Colors.Warning,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OutlinedTextField(
                value = value,
                onValueChange = onValueChange,
                readOnly = sendingAudio,
                trailingIcon = if (audioModel != null && !audio.hasAudio) {
                    { RecordAudioButton(audio, audioModel) }
                } else null,
                placeholder = {
                    Text(
                        if (!canSendHere) {
                            "Server unavailable"
                        } else if (audio.hasAudio) {
                            stringResource(R.string.audio_optional_text)
                        } else if (isLive) {
                            when {
                                activeDispatchMode != "steer_active" -> "Queue follow-up…"
                                replacesQuestion -> "Message the agent instead of answering…"
                                else -> "Steer running agent…"
                            }
                        } else {
                            "Message agent… ($ for skills, / for commands)"
                        },
                        color = T3Colors.Subtle,
                    )
                },
                maxLines = 5,
                modifier = Modifier.weight(1f).semantics(mergeDescendants = true) { contentDescription = "Message agent" },
                colors = OutlinedTextFieldDefaults.colors(
                    focusedBorderColor = T3Colors.Accent,
                    unfocusedBorderColor = T3Colors.Border,
                    focusedContainerColor = T3Colors.Background,
                    unfocusedContainerColor = T3Colors.Background,
                ),
            )
            val canSend = canSendHere && !sendingText && !sendingAudio && audio.canSubmit(audioModel) &&
                (value.text.isNotBlank() || audio.prompt != null)
            IconButton(
                onClick = onSend,
                enabled = canSend,
                modifier = Modifier
                    .size(44.dp)
                    .clip(CircleShape)
                    .background(if (canSend) T3Colors.Accent else T3Colors.SurfaceElevated),
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Filled.Send,
                    contentDescription = when {
                        !audio.hasAudio -> "Send"
                        isLive -> stringResource(R.string.audio_queue)
                        else -> stringResource(R.string.audio_send)
                    },
                    tint = if (canSend) Color(0xFF042016) else T3Colors.Subtle,
                    modifier = Modifier.size(20.dp),
                )
            }
        }
        }
    }
}

@Composable
private fun PillButton(
    text: String,
    accent: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelSmall,
        color = if (accent) T3Colors.Accent else T3Colors.Muted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier
            .alpha(if (enabled) 1f else 0.5f)
            .clip(RoundedCornerShape(8.dp))
            .background(if (accent) T3Colors.AccentSurface else T3Colors.SurfaceElevated)
            .border(1.dp, if (accent) T3Colors.Accent.copy(alpha = 0.4f) else T3Colors.Border, RoundedCornerShape(8.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 5.dp),
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ModelPickerSheet(
    providers: List<ProviderOption>,
    currentInstanceId: String,
    currentModel: String,
    onSelect: (instanceId: String, model: String, effort: ProviderOptionSelection?) -> Unit,
    onDismiss: () -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = T3Colors.Surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text("Provider & Model", style = MaterialTheme.typography.titleMedium, color = T3Colors.Foreground)
            if (providers.isEmpty()) {
                Text("Waiting for provider catalog from server…", color = T3Colors.Muted)
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                    contentPadding = PaddingValues(bottom = 28.dp),
                ) {
                    for (provider in providers) {
                        item(key = "hdr:${provider.instanceId}") {
                            Text(
                                text = "${provider.label} (${provider.state})",
                                style = MaterialTheme.typography.labelMedium,
                                color = T3Colors.Accent,
                                modifier = Modifier.padding(top = 8.dp, bottom = 2.dp),
                            )
                        }
                        items(provider.models, key = { "${provider.instanceId}:${it.slug}" }) { model ->
                            val selected = provider.instanceId == currentInstanceId && model.slug == currentModel
                            val effort = provider.reasoningEffortFor(model)
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(if (selected) T3Colors.AccentSurface else T3Colors.SurfaceElevated)
                                    .clickable { onSelect(provider.instanceId, model.slug, null) }
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                            ) {
                                Text(
                                    text = model.name,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = if (selected) T3Colors.Accent else T3Colors.Foreground,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                )
                                if (effort != null) {
                                    Row(
                                        modifier = Modifier
                                            .padding(top = 6.dp)
                                            .horizontalScroll(rememberScrollState()),
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        for (choice in effort.choices) {
                                            PillButton(
                                                text = choice.label,
                                                onClick = {
                                                    onSelect(
                                                        provider.instanceId,
                                                        model.slug,
                                                        ProviderOptionSelection(effort.id, choice.id),
                                                    )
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
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ModePickerSheet(
    currentRuntimeMode: String,
    currentInteractionMode: String,
    onSelectRuntimeMode: (String) -> Unit,
    onSelectInteractionMode: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = T3Colors.Surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text("Execution Mode", style = MaterialTheme.typography.titleMedium)
            val runtimeModes = listOf(
                "approval-required" to "Supervised (ask before actions)",
                "auto-accept-edits" to "Auto-accept edits",
                "auto" to "Auto",
                "full-access" to "Full access",
            )
            for ((value, label) in runtimeModes) {
                val selected = value == currentRuntimeMode
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(if (selected) T3Colors.AccentSurface else T3Colors.SurfaceElevated)
                        .clickable {
                            onSelectRuntimeMode(value)
                            onDismiss()
                        }
                        .padding(12.dp),
                ) {
                    Text(
                        text = label,
                        color = if (selected) T3Colors.Accent else T3Colors.Foreground,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }

            HorizontalDivider(color = T3Colors.Border)
            Text("Interaction Mode", style = MaterialTheme.typography.titleMedium)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((value, label) in listOf("default" to "Default", "plan" to "Plan")) {
                    val selected = value == currentInteractionMode
                    Button(
                        onClick = {
                            onSelectInteractionMode(value)
                            onDismiss()
                        },
                        colors = ButtonDefaults.buttonColors(
                            containerColor = if (selected) T3Colors.Accent else T3Colors.SurfaceElevated,
                            contentColor = if (selected) Color(0xFF042016) else T3Colors.Foreground,
                        ),
                    ) {
                        Text(label)
                    }
                }
            }
            Spacer(Modifier.height(18.dp))
        }
    }
}

@Composable
internal fun ResumeFromMirrorDialog(
    syncManager: T3SyncManager,
    sourceLabel: String,
    sourceIdentifier: String,
    sourceThreadId: String,
    candidates: List<EnvironmentSummary>,
    allProjects: List<ProjectEntity>,
    onSuccess: (targetEnv: EnvironmentSummary, result: codes.t3.android.sync.MirrorResumeResult) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var selectedEnvId by remember { mutableStateOf(candidates.firstOrNull()?.id) }
    var selectedProjectId by remember(selectedEnvId) { mutableStateOf<String?>(null) }
    var isResuming by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }

    val selectedEnv = candidates.firstOrNull { it.id == selectedEnvId }
    val targetProjects = remember(allProjects, selectedEnv?.id) {
        if (selectedEnv == null) emptyList()
        else allProjects.filter { it.environmentId == selectedEnv.id }
    }

    AlertDialog(
        onDismissRequest = { if (!isResuming) onDismiss() },
        containerColor = T3Colors.SurfaceElevated,
        title = { Text("Resume from cluster mirror") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = "Resume this thread from $sourceLabel with its conversation and latest mirrored git work, even while $sourceLabel is asleep.",
                    style = MaterialTheme.typography.bodySmall,
                    color = T3Colors.Muted,
                )
                if (candidates.isEmpty()) {
                    Text("Connect a server to resume this conversation.", style = MaterialTheme.typography.bodySmall)
                }
                for (candidate in candidates) {
                    val isSelected = candidate.id == selectedEnv?.id
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(if (isSelected) T3Colors.AccentSurface else T3Colors.Surface)
                            .clickable(enabled = !isResuming) {
                                selectedEnvId = candidate.id
                                selectedProjectId = null
                                errorText = null
                            }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = candidate.label,
                            style = MaterialTheme.typography.bodyMedium,
                            color = if (isSelected) T3Colors.Accent else T3Colors.Foreground,
                            fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                        )
                    }
                }
                if (targetProjects.isNotEmpty() && errorText != null) {
                    Text(
                        text = "Pick a destination project (optional):",
                        style = MaterialTheme.typography.labelSmall,
                        color = T3Colors.Muted,
                    )
                    for (proj in targetProjects.take(6)) {
                        val isPicked = proj.projectId == selectedProjectId
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .background(if (isPicked) T3Colors.AccentSurface else T3Colors.Surface)
                                .clickable(enabled = !isResuming) {
                                    selectedProjectId = if (isPicked) null else proj.projectId
                                }
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        ) {
                            Text(
                                text = proj.title,
                                style = MaterialTheme.typography.labelMedium,
                                color = if (isPicked) T3Colors.Accent else T3Colors.Foreground,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
                if (errorText != null) {
                    Text(
                        text = errorText!!,
                        style = MaterialTheme.typography.bodySmall,
                        color = T3Colors.Destructive,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = selectedEnv != null && !isResuming,
                onClick = {
                    val envTarget = selectedEnv ?: return@TextButton
                    isResuming = true
                    errorText = null
                    scope.launch {
                        runCatching {
                            syncManager.resumeThreadFromMirror(
                                targetEnvId = envTarget.id,
                                sourceIdentifier = sourceIdentifier,
                                sourceThreadId = sourceThreadId,
                                projectId = selectedProjectId,
                            )
                        }
                            .onSuccess { res ->
                                isResuming = false
                                onSuccess(envTarget, res)
                            }
                            .onFailure { err ->
                                ensureActive()
                                isResuming = false
                                errorText = err.message ?: "Failed to resume from mirror"
                            }
                    }
                },
            ) {
                Text(
                    text = if (isResuming) "Resuming…" else "Resume",
                    color = T3Colors.Accent,
                )
            }
        },
        dismissButton = {
            TextButton(enabled = !isResuming, onClick = onDismiss) {
                Text("Cancel", color = T3Colors.Muted)
            }
        },
    )
}
