package codes.t3.android.ui.review

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.t3.android.sync.ProjectFileEntry
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.theme.T3Colors

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DiffScreen(
    envId: String,
    threadId: String,
    syncManager: T3SyncManager,
    onBack: () -> Unit,
) {
    var loading by remember { mutableStateOf(true) }
    var diffText by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(envId, threadId) {
        loading = true
        error = null
        runCatching { syncManager.fetchFullThreadDiff(envId, threadId) }
            .onSuccess { diffText = it }
            .onFailure { error = it.message ?: "Failed to load diff" }
        loading = false
    }

    val lines = remember(diffText) { diffText.lines() }

    Scaffold(
        containerColor = T3Colors.Background,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = T3Colors.Background,
                    titleContentColor = T3Colors.Foreground,
                ),
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                    }
                },
                title = { Text("Thread Diff") },
            )
        },
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            when {
                loading -> CircularProgressIndicator(
                    color = T3Colors.Accent,
                    modifier = Modifier.align(Alignment.Center),
                )
                error != null -> Text(
                    text = error.orEmpty(),
                    color = T3Colors.Destructive,
                    modifier = Modifier.align(Alignment.Center).padding(24.dp),
                )
                diffText.isBlank() -> Text(
                    text = "No diff changes for this thread.",
                    color = T3Colors.Muted,
                    modifier = Modifier.align(Alignment.Center),
                )
                else -> {
                    val hScroll = rememberScrollState()
                    LazyColumn(
                        modifier = Modifier
                            .fillMaxSize()
                            .horizontalScroll(hScroll),
                        contentPadding = PaddingValues(vertical = 8.dp),
                    ) {
                        items(lines) { line ->
                            val (bg, fg) = when {
                                line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") ->
                                    T3Colors.SurfaceElevated to T3Colors.Info
                                line.startsWith("@@") -> T3Colors.InfoSurface to T3Colors.Info
                                line.startsWith("+") -> T3Colors.DiffAddBg to T3Colors.DiffAddText
                                line.startsWith("-") -> T3Colors.DiffDelBg to T3Colors.DiffDelText
                                else -> Color.Transparent to T3Colors.Foreground.copy(alpha = 0.85f)
                            }
                            Text(
                                text = line.ifEmpty { " " },
                                fontFamily = FontFamily.Monospace,
                                fontSize = 12.sp,
                                lineHeight = 17.sp,
                                color = fg,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .background(bg)
                                    .padding(horizontal = 10.dp, vertical = 1.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FilesScreen(
    envId: String,
    cwd: String,
    title: String,
    syncManager: T3SyncManager,
    onBack: () -> Unit,
) {
    var loading by remember { mutableStateOf(true) }
    var entries by remember { mutableStateOf<List<ProjectFileEntry>>(emptyList()) }
    var selectedFile by remember { mutableStateOf<String?>(null) }
    var fileContents by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(envId, cwd) {
        loading = true
        error = null
        runCatching { syncManager.listProjectFiles(envId, cwd) }
            .onSuccess { entries = it.sortedWith(compareBy({ it.kind != "directory" }, { it.path })) }
            .onFailure { error = it.message ?: "Failed to list files" }
        loading = false
    }

    LaunchedEffect(selectedFile) {
        val rel = selectedFile ?: return@LaunchedEffect
        loading = true
        error = null
        runCatching { syncManager.readProjectFile(envId, cwd, rel) }
            .onSuccess { fileContents = it }
            .onFailure { error = it.message ?: "Failed to read file" }
        loading = false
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
                    IconButton(onClick = {
                        if (selectedFile != null) {
                            selectedFile = null
                            fileContents = null
                        } else {
                            onBack()
                        }
                    }) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                    }
                },
                title = {
                    Text(
                        text = selectedFile ?: title,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                    )
                },
            )
        },
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            when {
                loading -> CircularProgressIndicator(
                    color = T3Colors.Accent,
                    modifier = Modifier.align(Alignment.Center),
                )
                error != null -> Text(
                    text = error.orEmpty(),
                    color = T3Colors.Destructive,
                    modifier = Modifier.align(Alignment.Center).padding(24.dp),
                )
                selectedFile != null && fileContents != null -> {
                    val hScroll = rememberScrollState()
                    LazyColumn(
                        modifier = Modifier
                            .fillMaxSize()
                            .horizontalScroll(hScroll),
                        contentPadding = PaddingValues(12.dp),
                    ) {
                        items(fileContents.orEmpty().lines()) { line ->
                            Text(
                                text = line.ifEmpty { " " },
                                fontFamily = FontFamily.Monospace,
                                fontSize = 12.sp,
                                lineHeight = 17.sp,
                                color = T3Colors.Foreground,
                            )
                        }
                    }
                }
                else -> {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        items(entries, key = { it.path }) { entry ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(T3Colors.Surface)
                                    .clickable(enabled = entry.kind != "directory") {
                                        selectedFile = entry.path
                                    }
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Icon(
                                    imageVector = if (entry.kind == "directory") Icons.Outlined.Folder else Icons.Outlined.Description,
                                    contentDescription = null,
                                    tint = if (entry.kind == "directory") T3Colors.Info else T3Colors.Muted,
                                )
                                Text(
                                    text = entry.path,
                                    fontFamily = FontFamily.Monospace,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = T3Colors.Foreground,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
