package codes.t3.android.ui.newthread

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import codes.t3.android.protocol.ProviderOption
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.launch
import kotlinx.serialization.builtins.ListSerializer

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewThreadSheet(
    syncManager: T3SyncManager,
    onThreadCreated: (envId: String, threadId: String) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val environments by syncManager.db.environments().observeAll().collectAsState(initial = emptyList())
    val projects by syncManager.db.projects().observeAll().collectAsState(initial = emptyList())

    var selectedEnvId by remember(environments) { mutableStateOf(environments.firstOrNull()?.id.orEmpty()) }
    val envProjects = remember(projects, selectedEnvId) {
        projects.filter { it.environmentId == selectedEnvId && it.archivedAt == null }
    }
    var selectedProjectId by remember(envProjects) { mutableStateOf(envProjects.firstOrNull()?.projectId.orEmpty()) }
    val selectedEnv = remember(environments, selectedEnvId) {
        environments.firstOrNull { it.id == selectedEnvId }
    }
    val providers = remember(selectedEnv?.providersJson) {
        val raw = selectedEnv?.providersJson ?: return@remember emptyList<ProviderOption>()
        runCatching {
            T3AuthClient.DefaultJson.decodeFromString(ListSerializer(ProviderOption.serializer()), raw)
        }.getOrDefault(emptyList())
    }
    val defaultProvider = remember(providers) {
        providers.firstOrNull { it.state == "ready" && it.models.isNotEmpty() } ?: providers.firstOrNull()
    }
    var selectedInstanceId by remember(defaultProvider) {
        mutableStateOf(defaultProvider?.instanceId.orEmpty())
    }
    val activeProvider = providers.firstOrNull { it.instanceId == selectedInstanceId } ?: defaultProvider
    var selectedModel by remember(activeProvider) {
        mutableStateOf(
            activeProvider?.models?.firstOrNull { it.isDefault }?.slug
                ?: activeProvider?.models?.firstOrNull()?.slug.orEmpty(),
        )
    }

    var prompt by remember { mutableStateOf("") }
    var useWorktree by remember { mutableStateOf(false) }
    var launching by remember { mutableStateOf(false) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = T3Colors.Surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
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
                            onClick = { selectedEnvId = env.id },
                            label = { Text(env.label) },
                        )
                    }
                }
            }

            Text("Project", style = MaterialTheme.typography.labelMedium, color = T3Colors.Muted)
            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for (project in envProjects) {
                    FilterChip(
                        selected = project.projectId == selectedProjectId,
                        onClick = { selectedProjectId = project.projectId },
                        label = { Text(project.title) },
                    )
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
                        for (m in models.take(8)) {
                            Text(
                                text = m.shortName ?: m.name,
                                style = MaterialTheme.typography.labelSmall,
                                color = if (m.slug == selectedModel) T3Colors.Accent else T3Colors.Muted,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(
                                        if (m.slug == selectedModel) T3Colors.AccentSurface else T3Colors.SurfaceElevated,
                                    )
                                    .clickable { selectedModel = m.slug }
                                    .padding(horizontal = 10.dp, vertical = 6.dp),
                            )
                        }
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text("Create new git worktree", style = MaterialTheme.typography.bodyMedium)
                Switch(checked = useWorktree, onCheckedChange = { useWorktree = it })
            }

            OutlinedTextField(
                value = prompt,
                onValueChange = { prompt = it },
                placeholder = { Text("What should the agent work on?") },
                minLines = 3,
                maxLines = 6,
                modifier = Modifier.fillMaxWidth(),
            )

            Button(
                onClick = {
                    if (selectedEnvId.isBlank() || selectedProjectId.isBlank()) return@Button
                    val proj = envProjects.firstOrNull { it.projectId == selectedProjectId }
                    val instId = selectedInstanceId.ifBlank { proj?.defaultModelInstanceId.orEmpty() }
                    val model = selectedModel.ifBlank { proj?.defaultModel.orEmpty() }
                    if (instId.isBlank() || model.isBlank()) {
                        Toast.makeText(context, "Select a provider and model first", Toast.LENGTH_SHORT).show()
                        return@Button
                    }
                    launching = true
                    scope.launch {
                        runCatching {
                            syncManager.launchThread(
                                envId = selectedEnvId,
                                projectId = selectedProjectId,
                                title = prompt.trim().lines().firstOrNull()?.take(60) ?: "New thread",
                                instanceId = instId,
                                model = model,
                                useWorktree = useWorktree,
                                initialPrompt = prompt.trim().ifEmpty { null },
                            )
                        }.onSuccess { newId ->
                            onDismiss()
                            onThreadCreated(selectedEnvId, newId)
                        }.onFailure { err ->
                            launching = false
                            Toast.makeText(context, err.message ?: "Failed to create thread", Toast.LENGTH_LONG).show()
                        }
                    }
                },
                enabled = !launching && selectedProjectId.isNotBlank(),
                modifier = Modifier.fillMaxWidth(),
                colors = ButtonDefaults.buttonColors(
                    containerColor = T3Colors.Accent,
                    contentColor = Color(0xFF042016),
                ),
            ) {
                Text(if (launching) "Creating…" else "Start Thread")
            }
            Spacer(Modifier.height(20.dp))
        }
    }
}
