package codes.t3.android.ui.review

import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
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
import androidx.compose.runtime.key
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
import codes.t3.android.sync.ProjectFilePreview
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.sync.WorkspaceQueries
import codes.t3.android.ui.components.MarkdownLink
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.ensureActive

// A minified file can be a single line wider than Compose can measure in a horizontal scroller.
private fun String.codeRows() = buildList {
    for (line in lineSequence()) {
        var start = 0
        while (line.length - start > 1024) {
            var end = start + 1024
            if (line[end].isLowSurrogate()) end--
            add(line.substring(start, end))
            start = end
        }
        add(line.substring(start))
    }
}

private fun String.rowOfLine(line: Int) =
    if (line <= 1) 0 else lineSequence().take(line - 1).joinToString("\n").codeRows().size

@Composable
internal fun <T> reviewResult(vararg keys: Any?, load: suspend () -> T): Result<T>? {
    var result by remember(*keys) { mutableStateOf<Result<T>?>(null) }
    LaunchedEffect(*keys) {
        val response = runCatching { load() }
        ensureActive()
        result = response
    }
    return result
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DiffScreen(
    envId: String,
    threadId: String,
    syncManager: T3SyncManager,
    onBack: () -> Unit,
) {
    val result = reviewResult(envId, threadId) {
        syncManager.workspace(envId).fullThreadDiff(threadId)
    }
    val diffText = result?.getOrNull()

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
                result == null -> CircularProgressIndicator(
                    color = T3Colors.Accent,
                    modifier = Modifier.align(Alignment.Center),
                )
                result.isFailure -> Text(
                    text = result.exceptionOrNull()?.message ?: "Failed to load diff",
                    color = T3Colors.Destructive,
                    modifier = Modifier.align(Alignment.Center).padding(24.dp),
                )
                diffText == null -> Text(
                    text = "No completed turn has a checkpoint yet.",
                    color = T3Colors.Muted,
                    modifier = Modifier.align(Alignment.Center).padding(24.dp),
                )
                diffText.isBlank() -> Text(
                    text = "No diff changes for this thread.",
                    color = T3Colors.Muted,
                    modifier = Modifier.align(Alignment.Center),
                )
                else -> {
                    val lines = remember(diffText) { diffText.codeRows() }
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

@Composable
fun FilesScreen(
    envId: String,
    cwd: String,
    title: String,
    syncManager: T3SyncManager,
    onBack: () -> Unit,
) {
    key(envId, cwd) {
        FileBrowser(cwd, title, syncManager.workspace(envId), onBack)
    }
}

/** One file from a link in a conversation. */
@Composable
internal fun LinkedFile(cwd: String, file: MarkdownLink.File, queries: WorkspaceQueries, onBack: () -> Unit) {
    val preview = reviewResult(cwd, file.path) { queries.readProjectFile(cwd, file.path) }
    FileScaffold(file.path.substringAfterLast('/'), preview, onBack) { FileContents(it, file.line) }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun <T> FileScaffold(title: String, result: Result<T>?, onBack: () -> Unit, content: @Composable (T) -> Unit) {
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
                title = { Text(text = title, style = MaterialTheme.typography.titleMedium, maxLines = 1) },
            )
        },
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            if (result == null) {
                CircularProgressIndicator(color = T3Colors.Accent, modifier = Modifier.align(Alignment.Center))
            } else {
                result.onSuccess { content(it) }.onFailure {
                    Text(
                        text = it.message ?: "Couldn’t load files.",
                        color = T3Colors.Destructive,
                        modifier = Modifier.align(Alignment.Center).padding(24.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun FileContents(file: ProjectFilePreview, line: Int? = null) {
    Column {
        if (file.truncated) PartialResults("Preview truncated. Only the beginning of this file is shown.")
        val rows = remember(file) { file.contents.codeRows() }
        val target = remember(file, line) { line?.let { file.contents.rowOfLine(it) }?.takeIf { it < rows.size } }
        LazyColumn(
            // Keeps a few lines above the target in view for context.
            state = rememberLazyListState(((target ?: 0) - 4).coerceAtLeast(0)),
            modifier = Modifier.fillMaxSize().horizontalScroll(rememberScrollState()),
            contentPadding = PaddingValues(12.dp),
        ) {
            itemsIndexed(rows) { index, row ->
                Text(
                    text = row.ifEmpty { " " },
                    modifier = if (index == target) Modifier.background(T3Colors.WarningSurface) else Modifier,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    color = T3Colors.Foreground,
                )
            }
        }
    }
}

@Composable
internal fun FileBrowser(cwd: String, title: String, queries: WorkspaceQueries, onBack: () -> Unit) {
    val listing = reviewResult(cwd) {
        val files = queries.listProjectFiles(cwd)
        files.copy(entries = files.entries.sortedWith(compareBy({ it.kind != "directory" }, { it.path })))
    }
    val listState = rememberLazyListState()
    var selectedFile by remember { mutableStateOf<String?>(null) }
    val preview = selectedFile?.let { path ->
        reviewResult(cwd, path) { queries.readProjectFile(cwd, path) }
    }
    val back = { if (selectedFile == null) onBack() else selectedFile = null }
    BackHandler(enabled = selectedFile != null, onBack = back)

    val path = selectedFile
    if (path != null) {
        FileScaffold(path, preview, back) { FileContents(it) }
        return
    }
    FileScaffold(title, listing, back) { directory ->
        Column {
            if (directory.truncated) PartialResults("File list truncated. Some paths are missing.")
            LazyColumn(
                state = listState,
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                items(directory.entries, key = { it.path }) { entry ->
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

@Composable
private fun PartialResults(text: String) {
    Text(
        text = text,
        color = T3Colors.Warning,
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.fillMaxWidth().background(T3Colors.WarningSurface).padding(12.dp),
    )
}
