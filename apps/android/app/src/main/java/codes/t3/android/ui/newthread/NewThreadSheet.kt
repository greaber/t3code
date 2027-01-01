package codes.t3.android.ui.newthread

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import codes.t3.android.R
import codes.t3.android.T3Application
import codes.t3.android.data.ProjectEntity
import codes.t3.android.protocol.ProviderOption
import codes.t3.android.protocol.ProviderOptionSelection
import codes.t3.android.protocol.RpcFailureException
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.ThreadLaunchAttempt
import codes.t3.android.protocol.ThreadLaunchDraft
import codes.t3.android.protocol.WorkspaceCatalog
import codes.t3.android.protocol.WorktreeBase
import codes.t3.android.protocol.audioModel
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.components.AudioPreview
import codes.t3.android.ui.components.ComposerCompletionLogic
import codes.t3.android.ui.components.ComposerCompletionPanel
import codes.t3.android.ui.components.RecordAudioButton
import codes.t3.android.ui.components.BindComposerAudio
import codes.t3.android.ui.components.ComposerAudio
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.serialization.builtins.ListSerializer

private const val PROJECT_PREVIEW_COUNT = 5

internal fun List<ProjectEntity>.projectsForNewThread(envId: String, activity: Map<String, Long>) =
    filter { it.environmentId == envId && it.archivedAt == null }
        .sortedWith(compareByDescending<ProjectEntity> { it.pinnedAt }.thenByDescending { activity[it.projectId] })

internal fun List<ProjectEntity>.projectPreview(selected: ProjectEntity?): List<ProjectEntity> {
    val first = take(PROJECT_PREVIEW_COUNT)
    return if (selected == null || selected in first) first else first.dropLast(1) + selected
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun NewThreadSheet(
    syncManager: T3SyncManager,
    onThreadCreated: (envId: String, threadId: String) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val db = syncManager.db
    val servers by remember(db) { db.environments().observeSummaries() }
        .collectAsStateWithLifecycle(initialValue = emptyList())
    val activeIds by syncManager.activeEnvironmentIds.collectAsStateWithLifecycle()
    val environments = remember(servers, activeIds) { servers.filter { it.id in activeIds } }
    val projects by remember(db) { db.projects().observeAll() }
        .collectAsStateWithLifecycle(initialValue = emptyList())

    var selectedEnvId by remember { mutableStateOf("") }
    LaunchedEffect(environments) {
        if (selectedEnvId.isBlank() || environments.none { it.id == selectedEnvId }) {
            selectedEnvId = environments.firstOrNull()?.id.orEmpty()
        }
    }

    // Take one snapshot per server so a run finishing doesn't move a project under the user's finger.
    var activity by remember(selectedEnvId) { mutableStateOf<Map<String, Long>?>(null) }
    LaunchedEffect(selectedEnvId) {
        activity = (context.applicationContext as T3Application).home.projectActivity(selectedEnvId)
    }
    val envProjects = remember(projects, selectedEnvId, activity) {
        activity?.let { projects.projectsForNewThread(selectedEnvId, it) }.orEmpty()
    }
    var showAllProjects by remember(selectedEnvId) { mutableStateOf(false) }
    var selectedProjectId by remember(selectedEnvId) { mutableStateOf("") }
    LaunchedEffect(envProjects, selectedEnvId) {
        if (selectedProjectId.isBlank() || envProjects.none { it.projectId == selectedProjectId }) {
            selectedProjectId = envProjects.firstOrNull()?.projectId.orEmpty()
        }
    }

    val selectedEnv = remember(environments, selectedEnvId) {
        environments.firstOrNull { it.id == selectedEnvId }
    }
    val selectedProject = remember(envProjects, selectedProjectId) {
        envProjects.firstOrNull { it.projectId == selectedProjectId }
    }
    val providerJson = key(selectedEnvId) {
        val json by remember(db, selectedEnvId) { db.environments().observeProvidersJson(selectedEnvId) }
            .collectAsStateWithLifecycle(initialValue = null)
        json
    }
    val providers = remember(providerJson) {
        val raw = providerJson ?: return@remember emptyList<ProviderOption>()
        runCatching {
            T3AuthClient.DefaultJson.decodeFromString(ListSerializer(ProviderOption.serializer()), raw)
        }.getOrDefault(emptyList())
    }
    val defaultProvider = remember(providers) {
        providers.firstOrNull { it.state == "ready" && it.models.isNotEmpty() } ?: providers.firstOrNull()
    }
    var selectedInstanceId by remember(selectedEnvId, defaultProvider) {
        mutableStateOf(defaultProvider?.instanceId.orEmpty())
    }
    val activeProvider = providers.firstOrNull { it.instanceId == selectedInstanceId } ?: defaultProvider
    var selectedModel by remember(activeProvider) {
        mutableStateOf(
            activeProvider?.models?.firstOrNull { it.isDefault }?.slug
                ?: activeProvider?.models?.firstOrNull()?.slug.orEmpty(),
        )
    }
    val launchInstanceId = if (selectedModel.isNotBlank()) {
        activeProvider?.instanceId.orEmpty()
    } else {
        selectedProject?.defaultModelInstanceId.orEmpty()
    }
    val launchModel = selectedModel.ifBlank { selectedProject?.defaultModel.orEmpty() }
    val launchProvider = providers.firstOrNull { it.instanceId == launchInstanceId }
    val effort = remember(launchProvider, launchModel) {
        launchProvider?.let { provider ->
            provider.models.firstOrNull { it.slug == launchModel }?.let(provider::reasoningEffortFor)
        }
    }
    var effortValue by remember(selectedEnvId, launchInstanceId, launchModel, effort) {
        mutableStateOf(effort?.initialValue)
    }
    val effortChoice = effort?.choices?.firstOrNull { it.id == effortValue }
    var effortExpanded by remember(selectedEnvId, launchInstanceId, launchModel, effort) { mutableStateOf(false) }

    var workspaceCatalog by remember(selectedEnvId, activeProvider?.instanceId, selectedProject?.workspaceRoot) {
        mutableStateOf<WorkspaceCatalog?>(null)
    }
    var catalogLoading by remember(selectedEnvId, activeProvider?.instanceId, selectedProject?.workspaceRoot) {
        mutableStateOf(false)
    }
    LaunchedEffect(
        selectedEnvId,
        selectedEnv?.connectionState,
        activeProvider?.instanceId,
        selectedProject?.workspaceRoot,
    ) {
        if (selectedEnvId.isBlank() || selectedEnv?.connectionState != "connected") return@LaunchedEffect
        val instanceId = activeProvider?.instanceId
        val cwd = selectedProject?.workspaceRoot
        if (instanceId == null && cwd.isNullOrBlank()) return@LaunchedEffect
        catalogLoading = true
        runCatching {
            syncManager.fetchWorkspaceCatalog(
                envId = selectedEnvId,
                instanceId = instanceId,
                cwd = cwd,
            )
        }.onSuccess { fetched ->
            workspaceCatalog = fetched
        }
        catalogLoading = false
    }
    val mergedCatalog = remember(activeProvider, workspaceCatalog) {
        ComposerCompletionLogic.mergeCatalogs(activeProvider, workspaceCatalog)
    }

    var promptValue by remember { mutableStateOf(TextFieldValue("")) }
    var runtimeMode by remember { mutableStateOf("full-access") }
    var useWorktree by remember { mutableStateOf(false) }
    val projectRoot = selectedProject?.workspaceRoot
    var worktreeBase by remember(selectedEnvId, selectedProjectId, projectRoot, useWorktree) {
        mutableStateOf<Result<WorktreeBase>?>(null)
    }
    LaunchedEffect(selectedEnvId, selectedProjectId, projectRoot, useWorktree, worktreeBase == null) {
        if (!useWorktree || projectRoot == null || worktreeBase != null) return@LaunchedEffect
        val result = runCatching { syncManager.workspace(selectedEnvId).worktreeBase(projectRoot) }
        ensureActive()
        worktreeBase = result
    }
    val base = worktreeBase?.getOrNull()
    val launchAttempt = remember(selectedEnvId, selectedProjectId) { ThreadLaunchAttempt() }
    var launching by remember { mutableStateOf(false) }
    val audioModel = providers.audioModel(launchInstanceId, launchModel)
    val audio = remember(selectedEnvId, selectedProjectId) {
        ComposerAudio(scope, selectedEnvId, selectedProjectId)
    }
    BindComposerAudio(audio, audioModel)
    DisposableEffect(audio) { onDispose { audio.discard() } }
    val canChangeDestination = !launching && !audio.hasAudio
    var showAddProjectDialog by remember { mutableStateOf(false) }

    val activeTrigger = remember(promptValue.text, promptValue.selection) {
        if (promptValue.selection.collapsed) {
            ComposerCompletionLogic.detectTrigger(promptValue.text, promptValue.selection.start)
        } else {
            null
        }
    }

    if (showAddProjectDialog && selectedEnvId.isNotBlank()) {
        AddProjectDialog(
            envId = selectedEnvId,
            envLabel = selectedEnv?.label ?: "Server",
            existingProjects = envProjects,
            syncManager = syncManager,
            onProjectCreated = { created ->
                selectedProjectId = created.projectId
                showAddProjectDialog = false
                Toast.makeText(context, "Added ${created.title}", Toast.LENGTH_SHORT).show()
            },
            onDismiss = { showAddProjectDialog = false },
        )
    }

    val submitting = rememberUpdatedState(launching)
    val sheetState = rememberModalBottomSheetState(
        skipPartiallyExpanded = true,
        confirmValueChange = remember { { next -> next != SheetValue.Hidden || !submitting.value } },
    )
    ModalBottomSheet(
        sheetState = sheetState,
        onDismissRequest = { if (!submitting.value) onDismiss() },
        containerColor = T3Colors.Surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("New Thread", style = MaterialTheme.typography.titleMedium, color = T3Colors.Foreground)

            if (environments.size > 1) {
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (env in environments) {
                        FilterChip(
                            selected = env.id == selectedEnvId,
                            enabled = canChangeDestination,
                            onClick = { selectedEnvId = env.id },
                            label = { Text(env.label) },
                        )
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text("Project", style = MaterialTheme.typography.labelMedium, color = T3Colors.Muted)
                val canAddProject = selectedEnvId.isNotBlank() && selectedEnv?.connectionState == "connected"
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .background(if (canAddProject) T3Colors.AccentSurface else T3Colors.SurfaceElevated)
                        .border(
                            1.dp,
                            if (canAddProject) T3Colors.Accent.copy(alpha = 0.4f) else T3Colors.Border,
                            RoundedCornerShape(8.dp),
                        )
                        .clickable(enabled = canChangeDestination && selectedEnvId.isNotBlank()) {
                            if (!canAddProject) {
                                Toast.makeText(
                                    context,
                                    "${selectedEnv?.label ?: "Server"} is not connected yet",
                                    Toast.LENGTH_SHORT,
                                ).show()
                            } else {
                                showAddProjectDialog = true
                            }
                        }
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.CreateNewFolder,
                        contentDescription = "Add project",
                        tint = if (canAddProject) T3Colors.Accent else T3Colors.Subtle,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = "Add project",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (canAddProject) T3Colors.Accent else T3Colors.Subtle,
                    )
                }
            }

            if (activity != null && envProjects.isEmpty()) {
                Text(
                    text = "No projects on ${selectedEnv?.label ?: "this server"} yet. Tap Add project to browse folders.",
                    style = MaterialTheme.typography.bodySmall,
                    color = T3Colors.Subtle,
                )
            } else {
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    val visible = if (showAllProjects) envProjects else envProjects.projectPreview(selectedProject)
                    for (project in visible) {
                        FilterChip(
                            selected = project.projectId == selectedProjectId,
                            enabled = canChangeDestination,
                            onClick = { selectedProjectId = project.projectId },
                            label = { Text(project.title) },
                        )
                    }
                    if (envProjects.size > PROJECT_PREVIEW_COUNT) {
                        TextButton(onClick = { showAllProjects = !showAllProjects }) {
                            Text(
                                if (showAllProjects) stringResource(R.string.new_thread_fewer_projects)
                                else stringResource(R.string.new_thread_all_projects, envProjects.size),
                            )
                        }
                    }
                }
            }

            if (providers.isNotEmpty()) {
                Text("Provider & Model", style = MaterialTheme.typography.labelMedium, color = T3Colors.Muted)
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (provider in providers.filter { it.models.isNotEmpty() }) {
                        FilterChip(
                            selected = provider.instanceId == selectedInstanceId,
                            enabled = !launching && !audio.recording,
                            onClick = {
                                selectedInstanceId = provider.instanceId
                                selectedModel = provider.models.firstOrNull { it.isDefault }?.slug
                                    ?: provider.models.firstOrNull()?.slug.orEmpty()
                            },
                            label = { Text(provider.label) },
                        )
                    }
                }
                val models = activeProvider?.models.orEmpty()
                if (models.isNotEmpty()) {
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        for (m in models.filterIndexed { index, model -> index < 8 || model.supportsAudioInput }) {
                            Text(
                                text = m.shortName ?: m.name,
                                style = MaterialTheme.typography.labelSmall,
                                color = if (m.slug == selectedModel) T3Colors.Accent else T3Colors.Muted,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(
                                        if (m.slug == selectedModel) T3Colors.AccentSurface else T3Colors.SurfaceElevated,
                                    )
                                    .clickable(enabled = !launching && !audio.recording) { selectedModel = m.slug }
                                    .padding(horizontal = 10.dp, vertical = 6.dp),
                            )
                        }
                    }
                }
            }

            if (launchModel.isNotBlank()) {
                val providerDefault = stringResource(R.string.new_thread_provider_default_effort)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        stringResource(R.string.new_thread_reasoning_effort),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    if (effort == null) {
                        Text(providerDefault, color = T3Colors.Muted)
                    } else {
                        Box {
                            OutlinedButton(onClick = { effortExpanded = true }, enabled = !launching) {
                                Text(effortChoice?.label ?: providerDefault)
                                Icon(Icons.Filled.ArrowDropDown, contentDescription = null)
                            }
                            DropdownMenu(
                                expanded = effortExpanded,
                                onDismissRequest = { effortExpanded = false },
                            ) {
                                if (effort.defaultValue == null) {
                                    DropdownMenuItem(
                                        text = { Text(providerDefault) },
                                        onClick = {
                                            effortValue = null
                                            effortExpanded = false
                                        },
                                    )
                                }
                                for (choice in effort.choices) {
                                    DropdownMenuItem(
                                        text = { Text(choice.label) },
                                        onClick = {
                                            effortValue = choice.id
                                            effortExpanded = false
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            Text("Access Mode", style = MaterialTheme.typography.labelMedium, color = T3Colors.Muted)
            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for ((value, label) in listOf(
                    "full-access" to "Full access",
                    "auto" to "Auto",
                    "approval-required" to "Supervised",
                )) {
                    FilterChip(
                        selected = runtimeMode == value,
                        enabled = !launching,
                        onClick = { runtimeMode = value },
                        label = { Text(label) },
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth().toggleable(
                    value = useWorktree,
                    enabled = !launching,
                    role = Role.Switch,
                    onValueChange = { useWorktree = it },
                ),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text("Create new git worktree", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                Switch(checked = useWorktree, onCheckedChange = null, enabled = !launching)
            }
            if (useWorktree && selectedProject != null) {
                Text(
                    text = when {
                        base != null -> "Start from ${base.ref}"
                        worktreeBase == null -> "Looking up the base branch…"
                        else -> worktreeBase?.exceptionOrNull()?.message ?: "Couldn’t load the base branch."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = if (worktreeBase?.isFailure == true) T3Colors.Destructive else T3Colors.Muted,
                )
                if (worktreeBase?.isFailure == true) {
                    TextButton(onClick = { worktreeBase = null }) { Text("Retry branch lookup") }
                }
            }

            if (activeTrigger != null && !launching) {
                ComposerCompletionPanel(
                    trigger = activeTrigger,
                    skills = mergedCatalog.skills,
                    slashCommands = mergedCatalog.slashCommands,
                    isLoading = catalogLoading || mergedCatalog.slashCommandsPending,
                    onSelect = { item ->
                        promptValue = ComposerCompletionLogic.applyCompletion(promptValue, activeTrigger, item)
                    },
                )
            }

            OutlinedTextField(
                value = promptValue,
                onValueChange = { promptValue = it },
                readOnly = launching,
                trailingIcon = if (audioModel != null && selectedProject != null && !audio.hasAudio && !launching) {
                    { RecordAudioButton(audio, audioModel) }
                } else null,
                placeholder = {
                    Text(if (audio.hasAudio) stringResource(R.string.audio_optional_text)
                        else "What should the agent work on? ($ for skills, / for commands)")
                },
                minLines = 3,
                maxLines = 6,
                modifier = Modifier.fillMaxWidth().semantics(mergeDescendants = true) { contentDescription = "Initial message" },
            )

            AudioPreview(audio, audioModel, launching)
            Button(
                onClick = {
                    if (launching || selectedEnvId.isBlank() || selectedProject == null || (useWorktree && base == null) ||
                        !audio.canSubmit(audioModel)
                    ) return@Button
                    if (launchInstanceId.isBlank() || launchModel.isBlank()) {
                        Toast.makeText(context, "Select a provider and model first", Toast.LENGTH_SHORT).show()
                        return@Button
                    }
                    val effortSelection = if (effort != null && effortChoice != null) {
                        ProviderOptionSelection(effort.id, effortChoice.id)
                    } else {
                        null
                    }
                    val draft = ThreadLaunchDraft(
                        envId = selectedEnvId,
                        projectId = selectedProjectId,
                        instanceId = launchInstanceId,
                        model = launchModel,
                        effort = effortSelection,
                        runtimeMode = runtimeMode,
                        worktreeBase = base,
                        prompt = promptValue.text.trim(),
                    )
                    audio.stop()
                    val recording = audio.prompt
                    launching = true
                    scope.launch {
                        runCatching {
                            syncManager.launchThread(draft, launchAttempt, recording)
                        }.onSuccess { newId ->
                            onDismiss()
                            onThreadCreated(draft.envId, newId)
                        }.onFailure { err ->
                            ensureActive()
                            launching = false
                            val message = if (err is RpcFailureException) {
                                err.message ?: "Couldn’t create thread"
                            } else {
                                "Couldn’t confirm creation. Tap Start Thread again to retry this request."
                            }
                            Toast.makeText(context, message, Toast.LENGTH_LONG).show()
                        }
                    }
                },
                enabled = !launching && selectedProject != null && (!useWorktree || base != null) && audio.canSubmit(audioModel),
                modifier = Modifier.fillMaxWidth(),
                colors = ButtonDefaults.buttonColors(
                    containerColor = T3Colors.Accent,
                    contentColor = Color(0xFF042016),
                ),
            ) {
                Text(when {
                    launching -> "Creating…"
                    audio.hasAudio -> stringResource(R.string.audio_start_thread)
                    else -> "Start Thread"
                })
            }
            Spacer(Modifier.height(20.dp))
        }
    }
}
