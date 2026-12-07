package codes.t3.android

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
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
import codes.t3.android.ui.home.HomeScreen
import codes.t3.android.ui.newthread.NewThreadSheet
import codes.t3.android.ui.palette.CommandPaletteSheet
import codes.t3.android.ui.review.DiffScreen
import codes.t3.android.ui.review.FilesScreen
import codes.t3.android.ui.settings.SettingsScreen
import codes.t3.android.ui.theme.T3Theme
import codes.t3.android.ui.thread.ThreadScreen
import kotlinx.coroutines.flow.MutableStateFlow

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

    override fun onResume() {
        super.onResume()
        // Trigger immediate prioritized catch-up & outbox flush on every foreground resume.
        (application as T3Application).syncManager.wakeAll()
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
    var showCommandPalette by remember { mutableStateOf(false) }
    var showNewThread by remember { mutableStateOf(false) }

    val deepLink by pendingThreadTarget.collectAsState()
    LaunchedEffect(deepLink) {
        val target = deepLink ?: return@LaunchedEffect
        pendingThreadTarget.value = null
        val encodedEnv = Uri.encode(target.first)
        val encodedThread = Uri.encode(target.second)
        navController.navigate("thread/$encodedEnv/$encodedThread") {
            launchSingleTop = true
        }
    }

    fun openThread(envId: String, threadId: String) {
        navController.navigate("thread/${Uri.encode(envId)}/${Uri.encode(threadId)}") {
            launchSingleTop = true
        }
    }

    NavHost(navController = navController, startDestination = "home") {
        composable("home") {
            HomeScreen(
                syncManager = syncManager,
                onOpenThread = ::openThread,
                onOpenSettings = { navController.navigate("settings") },
                onOpenCommandPalette = { showCommandPalette = true },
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
            val envId = Uri.decode(backStack.arguments?.getString("envId").orEmpty())
            val threadId = Uri.decode(backStack.arguments?.getString("threadId").orEmpty())
            ThreadScreen(
                envId = envId,
                threadId = threadId,
                syncManager = syncManager,
                onBack = { navController.popBackStack() },
                onOpenDiff = { e, t ->
                    navController.navigate("diff/${Uri.encode(e)}/${Uri.encode(t)}")
                },
                onOpenFiles = { e, cwd, title ->
                    navController.navigate(
                        "files/${Uri.encode(e)}/${Uri.encode(cwd)}/${Uri.encode(title)}",
                    )
                },
            )
        }

        composable(
            route = "diff/{envId}/{threadId}",
            arguments = listOf(
                navArgument("envId") { type = NavType.StringType },
                navArgument("threadId") { type = NavType.StringType },
            ),
        ) { backStack ->
            val envId = Uri.decode(backStack.arguments?.getString("envId").orEmpty())
            val threadId = Uri.decode(backStack.arguments?.getString("threadId").orEmpty())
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
            val envId = Uri.decode(backStack.arguments?.getString("envId").orEmpty())
            val cwd = Uri.decode(backStack.arguments?.getString("cwd").orEmpty())
            val title = Uri.decode(backStack.arguments?.getString("title").orEmpty())
            FilesScreen(
                envId = envId,
                cwd = cwd,
                title = title,
                syncManager = syncManager,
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

    if (showCommandPalette) {
        CommandPaletteSheet(
            syncManager = syncManager,
            onOpenThread = ::openThread,
            onNewThread = { showNewThread = true },
            onOpenSettings = { navController.navigate("settings") },
            onSyncNow = { syncManager.wakeAll() },
            onDismiss = { showCommandPalette = false },
        )
    }

    if (showNewThread) {
        NewThreadSheet(
            syncManager = syncManager,
            onThreadCreated = ::openThread,
            onDismiss = { showNewThread = false },
        )
    }
}
