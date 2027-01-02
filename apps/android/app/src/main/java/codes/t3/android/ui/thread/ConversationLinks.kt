package codes.t3.android.ui.thread

import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import codes.t3.android.R
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.components.MarkdownLink
import codes.t3.android.ui.components.markdownLink
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** Opens links in a conversation's messages: web pages, files on its server and other threads. */
@Composable
internal fun ConversationLinks(
    envId: String,
    threadId: String,
    syncManager: T3SyncManager,
    onOpenThread: (envId: String, threadId: String) -> Unit,
    onOpenFile: (envId: String, cwd: String, file: MarkdownLink.File) -> Unit,
    content: @Composable () -> Unit,
) {
    val context = LocalContext.current
    val browser = LocalUriHandler.current
    val scope = rememberCoroutineScope()
    val openThread by rememberUpdatedState(onOpenThread)
    val openFile by rememberUpdatedState(onOpenFile)
    val draft = threadComposerDraft(envId, threadId)
    val links = remember(envId, threadId, syncManager, browser, draft) {
        object : UriHandler {
            override fun openUri(uri: String) {
                when (val link = markdownLink(uri)) {
                    is MarkdownLink.Web -> try {
                        browser.openUri(link.url)
                    } catch (_: IllegalArgumentException) {
                        Toast.makeText(context, R.string.thread_link_failed, Toast.LENGTH_LONG).show()
                    }
                    is MarkdownLink.File -> scope.launch { openFile(envId, workspace(), link) }
                    // Settling the other thread goes Home, which would cancel this thread's upload.
                    is MarkdownLink.Thread -> if (draft.sendingAudio.value) {
                        Toast.makeText(context, R.string.audio_sending, Toast.LENGTH_SHORT).show()
                    } else scope.launch {
                        val target = connectionTo(link.environmentId)
                        if (target != null) openThread(target, link.threadId)
                        else Toast.makeText(context, R.string.thread_link_unknown_server, Toast.LENGTH_LONG).show()
                    }
                    null -> Unit
                }
            }

            private suspend fun workspace(): String {
                val thread = syncManager.db.threads().getById(envId, threadId)
                return thread?.worktreePath
                    ?: thread?.let { syncManager.db.projects().getById(envId, it.projectId)?.workspaceRoot }
                    ?: "/"
            }

            private suspend fun connectionTo(environmentId: String?): String? {
                val routes = syncManager.mirrorRoutes.first()
                if (environmentId == null || environmentId == routes.sourceId(envId)) return envId
                return routes.connectionTo(environmentId, syncManager.db.environments().observeSummaries().first())?.id
            }
        }
    }
    CompositionLocalProvider(LocalUriHandler provides links, content = content)
}
