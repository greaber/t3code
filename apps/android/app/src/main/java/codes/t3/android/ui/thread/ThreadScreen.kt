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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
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
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import codes.t3.android.R
import codes.t3.android.data.EnvironmentSummary
import codes.t3.android.data.OutboxEntity
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.ProjectEntity
import codes.t3.android.data.ThreadEntity
import codes.t3.android.data.ThreadItemEntity
import codes.t3.android.protocol.AudioModel
import codes.t3.android.protocol.ProviderOption
import codes.t3.android.protocol.ProviderOptionSelection
import codes.t3.android.protocol.ProviderSkillOption
import codes.t3.android.protocol.ProviderSlashCommandOption
import codes.t3.android.protocol.RpcFailureException
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3Commands
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.protocol.WorkspaceCatalog
import codes.t3.android.protocol.audioModel
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.components.AudioPreview
import codes.t3.android.ui.components.ComposerAudio
import codes.t3.android.ui.components.ComposerCompletionLogic
import codes.t3.android.ui.components.ComposerCompletionPanel
import codes.t3.android.ui.components.MarkdownText
import codes.t3.android.ui.components.RecordAudioButton
import codes.t3.android.ui.components.copyToClipboard
import codes.t3.android.ui.components.BindComposerAudio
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
    val value = mutableStateOf(TextFieldValue(""))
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
    onBack: () -> Unit,
    onOpenDiff: (envId: String, threadId: String) -> Unit,
    onOpenFiles: (envId: String, cwd: String, title: String) -> Unit,
    onOpenThread: (envId: String, threadId: String) -> Unit = { _, _ -> },
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    DisposableEffect(envId, threadId) {
        syncManager.setFocusedThread(envId, threadId)
        onDispose {
            syncManager.setFocusedThread(null, null)
        }
    }

    val db = syncManager.db
    val allEnvironments by remember(db) { db.environments().observeSummaries() }
        .collectAsStateWithLifecycle(initialValue = emptyList())
    val allProjects by remember(db) { db.projects().observeAll() }
        .collectAsStateWithLifecycle(initialValue = emptyList())
    val thread by remember(db, envId, threadId) { db.threads().observeById(envId, threadId) }
        .collectAsStateWithLifecycle(initialValue = null)
    val rows by remember(db, envId, threadId) {
        combine(
            db.threadItems().observeByThread(envId, threadId).distinctUntilChanged(),
            db.pendingRequests().observePendingForThread(envId, threadId).distinctUntilChanged(),
            ::groupTimelineItems,
        ).combine(db.outbox().observeForThread(envId, threadId)) { timeline, queued ->
            timeline to timeline.unconfirmed(queued)
        }.flowOn(Dispatchers.Default)
    }.collectAsStateWithLifecycle(initialValue = ThreadTimeline() to emptyList())
    val (timeline, outbox) = rows
    val displayEntries = timeline.entries
    val pendingRequests = timeline.pendingRequests

    val env = allEnvironments.firstOrNull { it.id == envId }
    val otherOnlineEnvs = remember(allEnvironments, envId) {
        allEnvironments.filter { it.id != envId && it.connectionState == "connected" }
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
    var composerValue by draft.value
    val audioModel = providers.audioModel(thread?.providerInstanceId, thread?.model)
    val audio = draft.audio
    BindComposerAudio(audio, audioModel)
    var sendingAudio by draft.sendingAudio
    BackHandler(enabled = sendingAudio) {
        Toast.makeText(context, R.string.audio_sending, Toast.LENGTH_SHORT).show()
    }
    var headerMenuExpanded by remember { mutableStateOf(false) }
    var showRenameDialog by remember { mutableStateOf(false) }
    var showResumeMirrorDialog by remember { mutableStateOf(false) }
    var showModelSheet by remember { mutableStateOf(false) }
    var showModeSheet by remember { mutableStateOf(false) }
    var showPrSheet by remember { mutableStateOf(false) }
    var activeDispatchMode by remember { mutableStateOf("steer_active") } // "steer_active" | "queue_after_active"

    val historyCursor = thread?.historyCursor?.takeIf { it.isNotBlank() }
    val headerSize = if (historyCursor != null) 1 else 0
    val scroll = rememberThreadScroll(scrollPositions, envId, threadId, timeline, outbox, headerSize)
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

    val isLive = thread?.status in setOf("running", "starting", "preparing", "waiting", "queued")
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
                    Column {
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
                            if (isLive) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(T3Colors.Accent),
                                )
                            }
                            val subtitle = buildList {
                                project?.title?.let { add(it) }
                                thread?.branch?.takeIf { it.isNotBlank() }?.let { add(it) }
                                if (env?.connectionState != "connected" && env != null) {
                                    add("Offline")
                                }
                            }.joinToString(" · ")
                            Text(
                                text = subtitle.ifEmpty { threadId },
                                style = MaterialTheme.typography.labelSmall,
                                color = if (env?.connectionState == "connected") T3Colors.Muted else T3Colors.Warning,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                },
                actions = {
                    if (request != null) {
                        TextButton(onClick = { scope.launch { scroll.showRequest(firstRequestIndex) } }) {
                            Text(if (request.kind == "user_input") "Answer" else "Review", color = T3Colors.Warning)
                        }
                    } else if (thread?.request?.hasPendingRequest == true) {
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
                                    scope.launch {
                                        runCatching {
                                            syncManager.togglePin(envId, threadId, thread?.pinnedAt == null)
                                        }.onFailure {
                                            Toast.makeText(context, it.message ?: "Failed", Toast.LENGTH_SHORT).show()
                                        }
                                    }
                                },
                            )
                            DropdownMenuItem(
                                text = { Text(if (thread?.settledOverride == "settled") "Move to Active" else "Settle") },
                                leadingIcon = { Icon(Icons.Outlined.CheckCircle, null, Modifier.size(18.dp)) },
                                onClick = {
                                    headerMenuExpanded = false
                                    scope.launch {
                                        runCatching {
                                            syncManager.toggleSettle(
                                                envId,
                                                threadId,
                                                thread?.settledOverride != "settled",
                                            )
                                        }
                                    }
                                },
                            )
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
                                    scope.launch {
                                        runCatching {
                                            syncManager.toggleArchive(envId, threadId, thread?.archivedAt == null)
                                        }
                                    }
                                },
                            )
                        }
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
            ThreadComposerBar(
                thread = thread,
                isLive = isLive,
                audio = audio,
                audioModel = audioModel,
                sendingAudio = sendingAudio,
                value = composerValue,
                onValueChange = { composerValue = it },
                skills = mergedCatalog.skills,
                slashCommands = mergedCatalog.slashCommands,
                catalogLoading = catalogLoading || mergedCatalog.slashCommandsPending,
                activeDispatchMode = activeDispatchMode,
                onToggleDispatchMode = {
                    activeDispatchMode = if (activeDispatchMode == "steer_active") {
                        "queue_after_active"
                    } else {
                        "steer_active"
                    }
                },
                onOpenModelPicker = { showModelSheet = true },
                onOpenModePicker = { showModeSheet = true },
                onStop = {
                    scope.launch {
                        runCatching {
                            syncManager.stopThread(envId, threadId, thread?.activeRunId)
                        }.onFailure {
                            Toast.makeText(context, it.message ?: "Could not stop", Toast.LENGTH_SHORT).show()
                        }
                    }
                },
                onSend = {
                    if (sendingAudio || !audio.canSubmit(audioModel)) return@ThreadComposerBar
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
                                composerValue = TextFieldValue("")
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
                    composerValue = TextFieldValue("")
                    val mode = if (isLive) activeDispatchMode else "start_immediately"
                    scope.launch {
                        syncManager.sendMessage(
                            envId = envId,
                            threadId = threadId,
                            text = textToSend,
                            dispatchMode = mode,
                            targetRunId = thread?.activeRunId,
                        )
                    }
                },
            )
        },
    ) { innerPadding ->
        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxSize()
                .nestedScroll(scroll)
                .padding(innerPadding),
            contentPadding = PaddingValues(start = 14.dp, end = 14.dp, top = 10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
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
            if (displayEntries.isEmpty() && pendingRequests.isEmpty() && outbox.isEmpty()) {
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
                    is TimelineDisplayEntry.Single -> TimelineItemRow(entry.item, scroll)
                    is TimelineDisplayEntry.WorkGroup -> WorkGroupCard(entry, scroll)
                }
            }

            items(items = pendingRequests, key = { "req:${it.requestId}" }) { req ->
                var submitting by remember(req.requestId) { mutableStateOf(false) }
                fun submitQuestion(action: suspend () -> Unit) {
                    if (submitting) return
                    submitting = true
                    scope.launch {
                        try {
                            action()
                        } catch (error: Exception) {
                            ensureActive()
                            Toast.makeText(context, error.message ?: "Failed", Toast.LENGTH_SHORT).show()
                            syncManager.reloadThread(envId, threadId)
                        } finally {
                            submitting = false
                        }
                    }
                }
                PendingRequestCard(
                    request = req,
                    submitting = submitting,
                    onDismissQuestion = {
                        submitQuestion { syncManager.dismissUserInput(envId, threadId, req.requestId) }
                    },
                    onReload = { syncManager.reloadThread(envId, threadId) },
                    onApprove = { decision ->
                        scope.launch {
                            runCatching {
                                syncManager.respondApproval(envId, threadId, req.requestId, decision)
                            }.onFailure {
                                Toast.makeText(context, it.message ?: "Failed", Toast.LENGTH_SHORT).show()
                            }
                        }
                    },
                    onAnswerQuestions = { answers ->
                        submitQuestion { syncManager.respondUserInput(envId, threadId, req.requestId, answers) }
                    },
                )
            }

            items(items = outbox, key = { "outbox:${it.commandId}" }) { entry ->
                OutboxMessageCard(
                    entry = entry,
                    onRetry = {
                        scope.launch { syncManager.retryOutboxMessage(entry.commandId, envId) }
                    },
                    onCancel = {
                        scope.launch { syncManager.cancelOutboxMessage(entry.commandId) }
                    },
                )
            }
            // Target the space after the final row, even when that row is taller than the screen.
            item { Spacer(Modifier) }
        }
    }

    if (showResumeMirrorDialog) {
        ResumeFromMirrorDialog(
            sourceLabel = env?.label ?: envId.removePrefix("t3link:"),
            candidates = otherOnlineEnvs,
            allProjects = allProjects,
            onResume = { targetEnv, projectId ->
                syncManager.resumeThreadFromMirror(
                    targetEnvId = targetEnv.id,
                    sourceEnvId = envId,
                    sourceThreadId = threadId,
                    projectId = projectId,
                )
            },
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
                        scope.launch {
                            runCatching { syncManager.renameThread(envId, threadId, draftTitle) }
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
                scope.launch {
                    runCatching {
                        syncManager.setModelSelection(envId, threadId, instanceId, model, effort)
                    }.onFailure {
                        Toast.makeText(context, it.message ?: "Failed to update model", Toast.LENGTH_SHORT).show()
                    }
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
            cwd = workspaceCwd,
            syncManager = syncManager,
            onDismiss = { showPrSheet = false },
        )
    }

    if (showModeSheet) {
        ModePickerSheet(
            currentRuntimeMode = thread?.runtimeMode ?: "auto",
            currentInteractionMode = thread?.interactionMode ?: "default",
            onSelectRuntimeMode = { mode ->
                scope.launch {
                    runCatching { syncManager.setRuntimeMode(envId, threadId, mode) }
                }
            },
            onSelectInteractionMode = { mode ->
                scope.launch {
                    runCatching { syncManager.setInteractionMode(envId, threadId, mode) }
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
    val activeQuestions = pendingRequests.mapNotNullTo(mutableSetOf()) {
        if (it.kind == "user_input") T3ProtocolParser.questionItemId(it.payloadJson) else null
    }
    val result = mutableListOf<TimelineDisplayEntry>()
    val userEntries = mutableMapOf<String, Int>()
    val workBuf = mutableListOf<ThreadItemEntity>()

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
        if (item.type == "assistant_message" && item.status == "cancelled" && item.text.isEmpty()) continue
        if (item.type == "user_input_request" && item.itemId in activeQuestions) continue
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
    return ThreadTimeline(result, userEntries.keys, pendingRequests)
}

@Composable
private fun WorkGroupCard(group: TimelineDisplayEntry.WorkGroup, scroll: ThreadScrollState) {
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
                    CollapsibleWorkCard(step, scroll, group.key)
                }
            }
        }
    }
}

@Composable
private fun TimelineItemRow(item: ThreadItemEntity, scroll: ThreadScrollState) {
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
            CollapsibleWorkCard(item, scroll)
        } else {
            Text(item.title.orEmpty(), style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
        }

        "reasoning", "command_execution", "file_change", "file_search", "web_search",
        "dynamic_tool", "subagent", "todo_list", "checkpoint" -> {
            CollapsibleWorkCard(item, scroll)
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
private fun CollapsibleWorkCard(item: ThreadItemEntity, scroll: ThreadScrollState, groupKey: String? = null) {
    val expanded = scroll.isExpanded(item.itemId) ?: (item.type == "todo_list")
    val report = item.type == "subagent" || item.type == "notification"
    val toggle = Modifier.clickable {
        scroll.setExpanded(item.itemId, !expanded, hasContent = item.text.isNotBlank(), groupKey = groupKey)
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(T3Colors.Surface)
            .border(1.dp, T3Colors.Border, RoundedCornerShape(10.dp))
            .then(if (report) Modifier else toggle),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (report) toggle else Modifier)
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
                    fontFamily = if (item.type == "command_execution" || item.type == "file_change") {
                        FontFamily.Monospace
                    } else {
                        FontFamily.SansSerif
                    },
                    color = T3Colors.Muted,
                    maxLines = if (report) Int.MAX_VALUE else 1,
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
        if (expanded && item.text.isNotBlank()) {
            val body = Modifier.padding(start = 11.dp, end = 11.dp, bottom = 8.dp)
            if (report) {
                MarkdownText(markdown = item.text, modifier = body)
                return@Column
            }
            Text(
                text = item.text.take(4000),
                modifier = body,
                style = MaterialTheme.typography.bodySmall,
                fontFamily = if (item.type == "command_execution" || item.type == "file_change") {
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
internal fun PendingRequestCard(
    request: PendingRequestEntity,
    submitting: Boolean,
    onDismissQuestion: () -> Unit,
    onReload: () -> Unit,
    onApprove: (decision: String) -> Unit,
    onAnswerQuestions: (JsonObject) -> Unit,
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
                TextButton(enabled = !submitting, onClick = onDismissQuestion) {
                    Text(stringResource(R.string.thread_dismiss_question))
                }
            }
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
            var choices by rememberSaveable(request.requestId) { mutableStateOf(mapOf<String, List<String>>()) }
            var custom by rememberSaveable(request.requestId) {
                mutableStateOf(questions.mapNotNull { q -> q.initialAnswer?.let { q.id to it } }.toMap())
            }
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
                                if (opt.description.isNotBlank()) {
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
                enabled = !submitting && answers != null,
                shape = RoundedCornerShape(10.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = T3Colors.Accent,
                    contentColor = Color(0xFF042016),
                ),
            ) {
                Text("Submit Answer")
            }
        } else {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = { onApprove("accept") },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = T3Colors.Accent,
                        contentColor = Color(0xFF042016),
                    ),
                ) {
                    Text("Approve")
                }
                OutlinedButton(onClick = { onApprove("acceptForSession") }) {
                    Text("Always", color = T3Colors.Foreground)
                }
                OutlinedButton(onClick = { onApprove("decline") }) {
                    Text("Deny", color = T3Colors.Destructive)
                }
            }
        }
    }
}

@Composable
private fun OutboxMessageCard(
    entry: OutboxEntity,
    onRetry: () -> Unit,
    onCancel: () -> Unit,
) {
    val context = LocalContext.current
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
        Column(
            modifier = Modifier
                .fillMaxWidth(0.90f)
                .clip(RoundedCornerShape(14.dp))
                .background(T3Colors.SurfaceElevated.copy(alpha = 0.7f))
                .border(
                    1.dp,
                    if (entry.status == "failed") T3Colors.Destructive else T3Colors.Accent.copy(alpha = 0.4f),
                    RoundedCornerShape(14.dp),
                )
                .padding(horizontal = 13.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            SelectionContainer {
                Text(entry.text, style = MaterialTheme.typography.bodyLarge, color = T3Colors.Foreground)
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
                modifier = Modifier.fillMaxWidth(),
            ) {
                SelectionContainer(modifier = Modifier.weight(1f)) {
                    Text(
                        text = when (entry.status) {
                            "sending" -> "Sending…"
                            "failed" -> entry.error ?: "Failed to send"
                            else -> "Queued · will send on connect"
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = if (entry.status == "failed") T3Colors.Destructive else T3Colors.Muted,
                    )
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
                if (entry.status == "failed") {
                    IconButton(onClick = onRetry, modifier = Modifier.size(28.dp)) {
                        Icon(Icons.Outlined.Refresh, "Retry", tint = T3Colors.Accent, modifier = Modifier.size(16.dp))
                    }
                }
                IconButton(onClick = onCancel, modifier = Modifier.size(28.dp)) {
                    Icon(Icons.Outlined.Delete, "Discard", tint = T3Colors.Muted, modifier = Modifier.size(16.dp))
                }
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
    value: TextFieldValue,
    onValueChange: (TextFieldValue) -> Unit,
    skills: List<ProviderSkillOption>,
    slashCommands: List<ProviderSlashCommandOption>,
    catalogLoading: Boolean,
    activeDispatchMode: String,
    onToggleDispatchMode: () -> Unit,
    onOpenModelPicker: () -> Unit,
    onOpenModePicker: () -> Unit,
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
                    enabled = !audio.hasAudio,
                    accent = true,
                    onClick = onToggleDispatchMode,
                )
                IconButton(onClick = onStop, modifier = Modifier.size(30.dp)) {
                    Icon(
                        imageVector = Icons.Outlined.StopCircle,
                        contentDescription = "Stop run",
                        tint = T3Colors.Destructive,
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
                        if (audio.hasAudio) {
                            stringResource(R.string.audio_optional_text)
                        } else if (isLive) {
                            if (activeDispatchMode == "steer_active") "Steer running agent…" else "Queue follow-up…"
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
            val canSend = !sendingAudio && audio.canSubmit(audioModel) &&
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
private fun ResumeFromMirrorDialog(
    sourceLabel: String,
    candidates: List<EnvironmentSummary>,
    allProjects: List<ProjectEntity>,
    onResume: suspend (targetEnv: EnvironmentSummary, projectId: String?) -> codes.t3.android.sync.MirrorResumeResult,
    onSuccess: (targetEnv: EnvironmentSummary, result: codes.t3.android.sync.MirrorResumeResult) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var selectedEnvId by remember(candidates) { mutableStateOf(candidates.firstOrNull()?.id) }
    var selectedProjectId by remember(selectedEnvId) { mutableStateOf<String?>(null) }
    var isResuming by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }

    val selectedEnv = candidates.firstOrNull { it.id == selectedEnvId } ?: candidates.firstOrNull()
    val targetProjects = remember(allProjects, selectedEnv?.id) {
        if (selectedEnv == null) emptyList()
        else allProjects.filter { it.environmentId == selectedEnv.id }
    }

    AlertDialog(
        onDismissRequest = { if (!isResuming) onDismiss() },
        containerColor = T3Colors.SurfaceElevated,
        title = { Text("Resume from cluster mirror") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = "Resume this thread from $sourceLabel with its conversation and latest mirrored git work, even while $sourceLabel is asleep.",
                    style = MaterialTheme.typography.bodySmall,
                    color = T3Colors.Muted,
                )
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
                        runCatching { onResume(envTarget, selectedProjectId) }
                            .onSuccess { res ->
                                isResuming = false
                                onSuccess(envTarget, res)
                            }
                            .onFailure { err ->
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
