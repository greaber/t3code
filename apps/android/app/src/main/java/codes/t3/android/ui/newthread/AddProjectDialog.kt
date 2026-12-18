package codes.t3.android.ui.newthread

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import codes.t3.android.data.ProjectEntity
import codes.t3.android.protocol.FilesystemBrowseEntry
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

object AddProjectPathHelper {
    fun normalizeWorkspaceRoot(rawPath: String): String {
        val trimmed = rawPath.trim()
        if (trimmed.isEmpty()) return ""
        if (trimmed == "/" || trimmed == "\\") return trimmed
        return trimmed.trimEnd('/', '\\')
    }

    fun folderBasename(rawPath: String): String {
        val normalized = normalizeWorkspaceRoot(rawPath)
        if (normalized.isEmpty() || normalized == "/" || normalized == "~") return ""
        return normalized.substringAfterLast('/').substringAfterLast('\\')
    }

    fun parentDirectoryOf(rawPath: String): String? {
        val normalized = normalizeWorkspaceRoot(rawPath)
        if (normalized.isEmpty() || normalized == "/" || normalized == "~") return null
        val lastSlash = normalized.lastIndexOf('/')
        if (lastSlash < 0) return null
        if (lastSlash == 0) return "/"
        return normalized.substring(0, lastSlash) + "/"
    }

    fun inferInitialBrowsePath(existingWorkspaceRoots: List<String>): String {
        val parents = existingWorkspaceRoots
            .map { normalizeWorkspaceRoot(it) }
            .filter { it.startsWith("/") && it.length > 1 }
            .mapNotNull { root ->
                val parent = parentDirectoryOf(root) ?: return@mapNotNull null
                // Prefer user repo roots over managed ~/.t3/projects scratch dirs when both exist.
                val isManagedT3 = parent.contains("/.t3/projects")
                parent to isManagedT3
            }

        val nonManaged = parents.filter { !it.second }.map { it.first }
        val pool = if (nonManaged.isNotEmpty()) nonManaged else parents.map { it.first }
        if (pool.isEmpty()) return "~/"

        return pool
            .groupingBy { it }
            .eachCount()
            .maxByOrNull { it.value }
            ?.key
            ?: "~/"
    }

    fun ensureTrailingSlash(path: String): String {
        val trimmed = path.trim()
        if (trimmed.isEmpty()) return "~/"
        return if (trimmed.endsWith("/") || trimmed.endsWith("\\")) trimmed else "$trimmed/"
    }

    fun resolveSubmitPath(rawInput: String, resolvedParentPath: String?, homePath: String?): String {
        val trimmed = rawInput.trim()
        if (trimmed == "~" || trimmed == "~/") {
            return normalizeWorkspaceRoot(homePath ?: resolvedParentPath ?: trimmed)
        }
        if (trimmed.startsWith("~/") && !homePath.isNullOrBlank()) {
            val base = normalizeWorkspaceRoot(homePath)
            val suffix = trimmed.removePrefix("~/").trimEnd('/', '\\')
            return if (suffix.isEmpty()) base else "$base/$suffix"
        }
        return normalizeWorkspaceRoot(trimmed)
    }
}

@Composable
fun AddProjectDialog(
    envId: String,
    envLabel: String,
    existingProjects: List<ProjectEntity>,
    syncManager: T3SyncManager,
    onProjectCreated: (ProjectEntity) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val existingRoots = remember(existingProjects) {
        existingProjects.map { AddProjectPathHelper.normalizeWorkspaceRoot(it.workspaceRoot) }.toSet()
    }
    val initialPath = remember(existingProjects) {
        AddProjectPathHelper.inferInitialBrowsePath(existingProjects.map { it.workspaceRoot })
    }

    var pathInput by remember(envId) { mutableStateOf(initialPath) }
    var titleInput by remember(envId) { mutableStateOf("") }
    var titleEditedManually by remember(envId) { mutableStateOf(false) }
    var resolvedParentPath by remember(envId) { mutableStateOf<String?>(null) }
    var homePath by remember(envId) { mutableStateOf<String?>(null) }
    var entries by remember(envId) { mutableStateOf<List<FilesystemBrowseEntry>>(emptyList()) }
    var browsing by remember(envId) { mutableStateOf(false) }
    var browseError by remember(envId) { mutableStateOf<String?>(null) }
    var submitError by remember(envId) { mutableStateOf<String?>(null) }
    var submitting by remember(envId) { mutableStateOf(false) }
    var refreshNonce by remember(envId) { mutableIntStateOf(0) }

    LaunchedEffect(envId, pathInput, refreshNonce) {
        val query = pathInput.trim()
        if (query.isEmpty()) {
            browsing = false
            entries = emptyList()
            browseError = null
            return@LaunchedEffect
        }
        delay(120L)
        browsing = true
        browseError = null
        runCatching {
            syncManager.browseFilesystem(envId = envId, partialPath = query)
        }.onSuccess { result ->
            resolvedParentPath = result.parentPath.takeIf { it.isNotBlank() }
            if ((query == "~" || query.startsWith("~/")) && result.parentPath.isNotBlank()) {
                val remainder = query.removePrefix("~").trimStart('/')
                if (remainder.isEmpty() || !remainder.contains('/')) {
                    homePath = result.parentPath
                }
            }
            entries = result.entries
            browseError = null
        }.onFailure { err ->
            ensureActive()
            entries = emptyList()
            browseError = err.message ?: "Could not browse directory"
        }
        browsing = false
    }

    fun syncAutoTitle(newPath: String) {
        if (!titleEditedManually) {
            val base = AddProjectPathHelper.folderBasename(newPath)
            if (base.isNotEmpty()) {
                titleInput = base
            }
        }
    }

    fun submitProject(targetPath: String, targetTitle: String) {
        val effectiveRoot = AddProjectPathHelper.resolveSubmitPath(targetPath, resolvedParentPath, homePath)
        if (effectiveRoot.isBlank()) {
            submitError = "Choose a folder path first."
            return
        }
        val effectiveTitle = targetTitle.trim().ifEmpty {
            AddProjectPathHelper.folderBasename(effectiveRoot).ifEmpty { effectiveRoot }
        }
        submitting = true
        submitError = null
        scope.launch {
            runCatching {
                syncManager.createProject(
                    envId = envId,
                    title = effectiveTitle,
                    workspaceRoot = effectiveRoot,
                    createWorkspaceRootIfMissing = false,
                )
            }.onSuccess { created ->
                submitting = false
                onProjectCreated(created)
            }.onFailure { err ->
                ensureActive()
                submitting = false
                submitError = err.message ?: "Failed to add project"
            }
        }
    }

    val currentDirForUp = resolvedParentPath?.takeIf { pathInput.trim().endsWith("/") || pathInput.trim() == "~" }
        ?: AddProjectPathHelper.normalizeWorkspaceRoot(pathInput)
    val upPath = AddProjectPathHelper.parentDirectoryOf(currentDirForUp)
    val normalizedTarget = AddProjectPathHelper.resolveSubmitPath(pathInput, resolvedParentPath, homePath)
    val alreadyAdded = normalizedTarget in existingRoots

    Dialog(
        onDismissRequest = { if (!submitting) onDismiss() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp),
            shape = RoundedCornerShape(16.dp),
            color = T3Colors.Surface,
            tonalElevation = 6.dp,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .border(1.dp, T3Colors.Border, RoundedCornerShape(16.dp))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = "Add project on $envLabel",
                    style = MaterialTheme.typography.titleMedium,
                    color = T3Colors.Foreground,
                )

                OutlinedTextField(
                    value = pathInput,
                    onValueChange = { next ->
                        pathInput = next
                        submitError = null
                        syncAutoTitle(next)
                    },
                    label = { Text("Folder path on $envLabel") },
                    placeholder = { Text("/path/to/repo") },
                    singleLine = true,
                    textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                    modifier = Modifier.fillMaxWidth(),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedBorderColor = T3Colors.Accent,
                        unfocusedBorderColor = T3Colors.Border,
                        focusedContainerColor = T3Colors.Background,
                        unfocusedContainerColor = T3Colors.Background,
                    ),
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SmallNavChip(
                        label = "Up",
                        icon = Icons.Outlined.ArrowUpward,
                        enabled = upPath != null && !submitting,
                        onClick = {
                            upPath?.let { parent ->
                                pathInput = parent
                                submitError = null
                                syncAutoTitle(parent)
                            }
                        },
                    )
                    SmallNavChip(
                        label = "Home",
                        icon = Icons.Outlined.Home,
                        enabled = !submitting,
                        onClick = {
                            pathInput = "~/"
                            submitError = null
                        },
                    )
                    Spacer(Modifier.weight(1f))
                    if (!resolvedParentPath.isNullOrBlank()) {
                        Text(
                            text = resolvedParentPath.orEmpty(),
                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                            color = T3Colors.Subtle,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                    }
                    IconButton(
                        onClick = { refreshNonce += 1 },
                        modifier = Modifier.size(28.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Refresh,
                            contentDescription = "Refresh folders",
                            tint = T3Colors.Muted,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }

                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 120.dp, max = 210.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(T3Colors.Background)
                        .border(1.dp, T3Colors.Border, RoundedCornerShape(10.dp)),
                ) {
                    when {
                        browsing && entries.isEmpty() -> {
                            Row(
                                modifier = Modifier
                                    .align(Alignment.Center)
                                    .padding(16.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = T3Colors.Accent,
                                )
                                Text("Browsing $envLabel…", style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
                            }
                        }
                        browseError != null -> {
                            Text(
                                text = browseError.orEmpty(),
                                style = MaterialTheme.typography.bodySmall,
                                color = T3Colors.Warning,
                                modifier = Modifier
                                    .align(Alignment.CenterStart)
                                    .padding(12.dp),
                            )
                        }
                        entries.isEmpty() -> {
                            Text(
                                text = "No subdirectories here. Tap Add Project to register this folder.",
                                style = MaterialTheme.typography.bodySmall,
                                color = T3Colors.Subtle,
                                modifier = Modifier
                                    .align(Alignment.CenterStart)
                                    .padding(12.dp),
                            )
                        }
                        else -> {
                            LazyColumn(modifier = Modifier.fillMaxWidth()) {
                                items(entries, key = { it.fullPath }) { entry ->
                                    val isExisting = AddProjectPathHelper.normalizeWorkspaceRoot(entry.fullPath) in existingRoots
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable(enabled = !submitting) {
                                                val nextPath = AddProjectPathHelper.ensureTrailingSlash(entry.fullPath)
                                                pathInput = nextPath
                                                submitError = null
                                                syncAutoTitle(entry.fullPath)
                                            }
                                            .padding(horizontal = 10.dp, vertical = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Outlined.Folder,
                                            contentDescription = null,
                                            tint = if (isExisting) T3Colors.Subtle else T3Colors.Accent,
                                            modifier = Modifier.size(18.dp),
                                        )
                                        Text(
                                            text = entry.name,
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = if (isExisting) T3Colors.Muted else T3Colors.Foreground,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f),
                                        )
                                        if (isExisting) {
                                            Text(
                                                text = "Added",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = T3Colors.Subtle,
                                            )
                                        } else {
                                            Text(
                                                text = "Add",
                                                style = MaterialTheme.typography.labelSmall,
                                                fontWeight = FontWeight.Medium,
                                                color = T3Colors.Accent,
                                                modifier = Modifier
                                                    .clip(RoundedCornerShape(6.dp))
                                                    .background(T3Colors.AccentSurface)
                                                    .clickable(enabled = !submitting) {
                                                        submitProject(entry.fullPath, entry.name)
                                                    }
                                                    .padding(horizontal = 8.dp, vertical = 4.dp),
                                            )
                                        }
                                    }
                                    HorizontalDivider(color = T3Colors.Border.copy(alpha = 0.5f))
                                }
                            }
                        }
                    }
                }

                OutlinedTextField(
                    value = titleInput,
                    onValueChange = {
                        titleInput = it
                        titleEditedManually = it.isNotBlank()
                    },
                    label = { Text("Project name (optional)") },
                    placeholder = {
                        Text(
                            AddProjectPathHelper.folderBasename(normalizedTarget).ifEmpty { "Derived from folder" },
                        )
                    },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedBorderColor = T3Colors.Accent,
                        unfocusedBorderColor = T3Colors.Border,
                        focusedContainerColor = T3Colors.Background,
                        unfocusedContainerColor = T3Colors.Background,
                    ),
                )

                if (alreadyAdded) {
                    Text(
                        text = "This folder is already added on $envLabel.",
                        style = MaterialTheme.typography.bodySmall,
                        color = T3Colors.Warning,
                    )
                }

                if (!submitError.isNullOrBlank()) {
                    Text(
                        text = submitError.orEmpty(),
                        style = MaterialTheme.typography.bodySmall,
                        color = T3Colors.Destructive,
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(
                        onClick = onDismiss,
                        enabled = !submitting,
                    ) {
                        Text("Cancel", color = T3Colors.Muted)
                    }
                    Button(
                        onClick = { submitProject(pathInput, titleInput) },
                        enabled = !submitting && normalizedTarget.isNotBlank() && !alreadyAdded,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = T3Colors.Accent,
                            contentColor = Color(0xFF042016),
                        ),
                    ) {
                        Text(if (submitting) "Adding…" else "Add Project")
                    }
                }
            }
        }
    }
}

@Composable
private fun SmallNavChip(
    label: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(8.dp))
            .background(T3Colors.SurfaceElevated)
            .border(1.dp, T3Colors.Border, RoundedCornerShape(8.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = label,
            tint = if (enabled) T3Colors.Foreground else T3Colors.Subtle,
            modifier = Modifier.size(14.dp),
        )
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = if (enabled) T3Colors.Foreground else T3Colors.Subtle,
        )
    }
}
