package codes.t3.android

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.core.content.ContextCompat
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import codes.t3.android.protocol.T3LinkNative
import codes.t3.android.sync.T3Notifier
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.components.MarkdownLink
import codes.t3.android.ui.home.HomeScreen
import codes.t3.android.ui.newthread.NewThreadDraft
import codes.t3.android.ui.newthread.NewThreadSheet
import codes.t3.android.ui.review.DiffScreen
import codes.t3.android.ui.review.FilesScreen
import codes.t3.android.ui.review.LinkedFile
import codes.t3.android.ui.settings.SettingsScreen
import codes.t3.android.ui.theme.T3Theme
import codes.t3.android.ui.thread.ConversationLinks
import codes.t3.android.ui.thread.ThreadScreen
import codes.t3.android.ui.thread.ThreadScrollPositions
import codes.t3.android.ui.thread.threadActions
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

class MainActivity : ComponentActivity() {
    private val pendingThreadTarget = MutableStateFlow<Pair<String, String>?>(null)

    private val requestNotifPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* optional */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
        )
        handleIntent(intent)
        maybeRequestNotificationPermission()

        val syncManager = (application as T3Application).syncManager
        setContent {
            T3Theme {
                T3NavApp(
                    syncManager = syncManager,
                    pendingThreadTarget = pendingThreadTarget,
                )
            }
        }
    }

    override fun onStart() {
        super.onStart()
        val sync = (application as T3Application).syncManager
        lifecycleScope.launch {
            try {
                if (sync.preferences.current().automaticUpdateChecks) {
                    sync.appUpdater.checks.check(manual = false)
                }
            } catch (_: java.io.IOException) {
                // A manual check in Settings reports connection errors.
            } catch (_: IllegalArgumentException) {
                // Ignore malformed release data during a foreground check.
            }
        }
    }

    override fun onRestart() {
        super.onRestart()
        lifecycleScope.launch { (application as T3Application).syncManager.refresh() }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        val dataUri = intent.data
        if (dataUri != null && dataUri.scheme.equals("t3code", ignoreCase = true)) {
            val rawLink = dataUri.toString()
            val syncManager = (application as T3Application).syncManager
            if (T3LinkNative.isPairInviteUri(rawLink)) {
                Toast.makeText(this, "Pairing t3-link mesh (PQ QUIC)…", Toast.LENGTH_SHORT).show()
                lifecycleScope.launch {
                    syncManager.applyT3LinkConfig(rawLink)
                        .onSuccess {
                            Toast.makeText(
                                this@MainActivity,
                                "Paired t3-link mesh — discovering servers…",
                                Toast.LENGTH_SHORT,
                            ).show()
                        }
                        .onFailure { err ->
                            ensureActive()
                            Toast.makeText(
                                this@MainActivity,
                                err.message ?: "t3-link pairing failed",
                                Toast.LENGTH_LONG,
                            ).show()
                        }
                }
                return
            }
            lifecycleScope.launch {
                runCatching { syncManager.addServer(rawLink, "") }
                    .onSuccess { env ->
                        Toast.makeText(this@MainActivity, "Paired ${env.label}", Toast.LENGTH_SHORT).show()
                    }
                    .onFailure { err ->
                        ensureActive()
                        Toast.makeText(
                            this@MainActivity,
                            err.message ?: "Pairing link failed",
                            Toast.LENGTH_LONG,
                        ).show()
                    }
            }
            return
        }
        val envId = intent.getStringExtra(T3Notifier.EXTRA_ENV_ID)
        val threadId = intent.getStringExtra(T3Notifier.EXTRA_THREAD_ID)
        if (!envId.isNullOrBlank() && !threadId.isNullOrBlank()) {
            pendingThreadTarget.value = envId to threadId
        }
    }

    private fun maybeRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            requestNotifPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}

@Composable
private fun T3NavApp(
    syncManager: T3SyncManager,
    pendingThreadTarget: MutableStateFlow<Pair<String, String>?>,
) {
    val navController = rememberNavController()
    val actions = threadActions()
    LaunchedEffect(syncManager, actions) {
        syncManager.db.environments().observeSummaries()
            .map { rows -> rows.mapTo(mutableSetOf()) { it.id } }
            .distinctUntilChanged()
            .collect { actions.retainEnvironments(it) }
    }
    val scrollPositions = remember { ThreadScrollPositions() }
    var showNewThread by remember { mutableStateOf(false) }

    fun openThread(envId: String, threadId: String, replaceCurrent: Boolean = true) {
        navController.navigate("thread/${NavArgCodec.encode(envId)}/${NavArgCodec.encode(threadId)}") {
            launchSingleTop = replaceCurrent
        }
    }

    val deepLink by pendingThreadTarget.collectAsState()
    LaunchedEffect(deepLink) {
        val target = deepLink ?: return@LaunchedEffect
        pendingThreadTarget.value = null
        openThread(target.first, target.second)
    }

    NavHost(navController = navController, startDestination = "home") {
        composable("home") {
            HomeScreen(
                actions = actions,
                syncManager = syncManager,
                onOpenThread = { e, t -> openThread(e, t) },
                onOpenSettings = { navController.navigate("settings") },
                onOpenNewThread = { showNewThread = true },
            )
        }

        composable(
            route = "thread/{envId}/{threadId}",
            arguments = listOf(
                navArgument("envId") { type = NavType.StringType },
                navArgument("threadId") { type = NavType.StringType },
            ),
        ) { backStack ->
            val envId = NavArgCodec.decode(backStack.arguments?.getString("envId").orEmpty())
            val threadId = NavArgCodec.decode(backStack.arguments?.getString("threadId").orEmpty())
            key(envId, threadId) {
                ConversationLinks(
                    envId = envId,
                    threadId = threadId,
                    syncManager = syncManager,
                    // Back returns to the conversation with the link.
                    onOpenThread = { e, t -> if (e != envId || t != threadId) openThread(e, t, replaceCurrent = false) },
                    onOpenFile = { e, cwd, file ->
                        navController.navigate(
                            "file/${NavArgCodec.encode(e)}/${NavArgCodec.encode(cwd)}/${NavArgCodec.encode(file.path)}?line=${file.line ?: 0}",
                        )
                    },
                ) {
                    ThreadScreen(
                        actions = actions,
                        envId = envId,
                        threadId = threadId,
                        syncManager = syncManager,
                        scrollPositions = scrollPositions,
                        onBack = { navController.popBackStack() },
                        onSettled = {
                            navController.currentDestination?.route == "home" ||
                                (navController.currentBackStackEntry === backStack &&
                                    navController.popBackStack("home", inclusive = false))
                        },
                        onOpenDiff = { e, t ->
                            navController.navigate("diff/${NavArgCodec.encode(e)}/${NavArgCodec.encode(t)}")
                        },
                        onOpenFiles = { e, cwd, title ->
                            navController.navigate(
                                "files/${NavArgCodec.encode(e)}/${NavArgCodec.encode(cwd)}/${NavArgCodec.encode(title.ifBlank { "Files" })}",
                            )
                        },
                        onOpenThread = { e, t -> openThread(e, t) },
                    )
                }
            }
        }

        composable(
            route = "diff/{envId}/{threadId}",
            arguments = listOf(
                navArgument("envId") { type = NavType.StringType },
                navArgument("threadId") { type = NavType.StringType },
            ),
        ) { backStack ->
            val envId = NavArgCodec.decode(backStack.arguments?.getString("envId").orEmpty())
            val threadId = NavArgCodec.decode(backStack.arguments?.getString("threadId").orEmpty())
            DiffScreen(
                envId = envId,
                threadId = threadId,
                syncManager = syncManager,
                onBack = { navController.popBackStack() },
            )
        }

        composable(
            route = "files/{envId}/{cwd}/{title}",
            arguments = listOf(
                navArgument("envId") { type = NavType.StringType },
                navArgument("cwd") { type = NavType.StringType },
                navArgument("title") { type = NavType.StringType },
            ),
        ) { backStack ->
            val envId = NavArgCodec.decode(backStack.arguments?.getString("envId").orEmpty())
            val cwd = NavArgCodec.decode(backStack.arguments?.getString("cwd").orEmpty())
            val title = NavArgCodec.decode(backStack.arguments?.getString("title").orEmpty())
            FilesScreen(
                envId = envId,
                cwd = cwd,
                title = title,
                syncManager = syncManager,
                onBack = { navController.popBackStack() },
            )
        }

        composable(
            route = "file/{envId}/{cwd}/{path}?line={line}",
            arguments = listOf(
                navArgument("envId") { type = NavType.StringType },
                navArgument("cwd") { type = NavType.StringType },
                navArgument("path") { type = NavType.StringType },
                navArgument("line") {
                    type = NavType.IntType
                    defaultValue = 0
                },
            ),
        ) { backStack ->
            val envId = NavArgCodec.decode(backStack.arguments?.getString("envId").orEmpty())
            val cwd = NavArgCodec.decode(backStack.arguments?.getString("cwd").orEmpty())
            val path = NavArgCodec.decode(backStack.arguments?.getString("path").orEmpty())
            val line = backStack.arguments?.getInt("line")?.takeIf { it > 0 }
            LinkedFile(
                cwd = cwd,
                file = MarkdownLink.File(path, line),
                queries = syncManager.workspace(envId),
                onBack = { navController.popBackStack() },
            )
        }

        composable("settings") {
            SettingsScreen(
                syncManager = syncManager,
                onBack = { navController.popBackStack() },
            )
        }
    }

    if (showNewThread) {
        NewThreadSheet(
            syncManager = syncManager,
            draft = actions.newThread,
            onThreadCreated = { envId, threadId ->
                actions.newThread = NewThreadDraft()
                openThread(envId, threadId)
            },
            onDismiss = {
                showNewThread = false
                if (actions.newThread.prompt.text.isBlank()) actions.newThread = NewThreadDraft()
            },
        )
    }
}
