package codes.t3.android.ui.settings

import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.OpenInBrowser
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import codes.t3.android.BuildConfig
import codes.t3.android.data.EnvironmentEntity
import codes.t3.android.data.T3UserPreferences
import codes.t3.android.data.TailnetEntity
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.tailnet.TailnetRuntimeState
import codes.t3.android.ui.theme.T3Colors
import codes.t3.android.update.AppReleaseInfo
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    syncManager: T3SyncManager,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val environments by syncManager.db.environments().observeAll().collectAsState(initial = emptyList())
    val tailnets by syncManager.db.tailnets().observeAll().collectAsState(initial = emptyList())
    val tailnetRuntimes by syncManager.tsnet.runtimeStates.collectAsState()
    val tsnetHelperError by syncManager.tsnet.helperError.collectAsState()
    val prefs by syncManager.preferences.flow.collectAsState(initial = T3UserPreferences())

    var pendingAutoOpenTailnetId by remember { mutableStateOf<String?>(null) }
    var addingTailnet by remember { mutableStateOf(false) }

    // Auto-open Tailscale sign-in page once when the user taps "+ Add Tailnet"
    LaunchedEffect(pendingAutoOpenTailnetId, tailnetRuntimes) {
        val targetId = pendingAutoOpenTailnetId ?: return@LaunchedEffect
        val url = tailnetRuntimes[targetId]?.authUrl ?: return@LaunchedEffect
        pendingAutoOpenTailnetId = null
        runCatching {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        }
    }

    var urlInput by remember { mutableStateOf("") }
    var tokenInput by remember { mutableStateOf("") }
    var labelInput by remember { mutableStateOf("") }
    var pairing by remember { mutableStateOf(false) }
    var pairError by remember { mutableStateOf<String?>(null) }

    var checkingUpdate by remember { mutableStateOf(false) }
    var availableRelease by remember { mutableStateOf<AppReleaseInfo?>(null) }
    var updateStatus by remember { mutableStateOf<String?>(null) }
    var downloadingProgress by remember { mutableFloatStateOf(-1f) }

    val powerManager = context.getSystemService(PowerManager::class.java)
    val ignoringBatteryOpt = powerManager?.isIgnoringBatteryOptimizations(context.packageName) == true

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
                title = { Text("Servers & Sync") },
            )
        },
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // Built-in Multi-Tailnet Userspace Tailscale
            item(key = "built_in_tailnets") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(T3Colors.Surface)
                        .border(1.dp, T3Colors.Border, RoundedCornerShape(14.dp))
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text("Built-in Tailscale (Multi-Tailnet)", style = MaterialTheme.typography.titleMedium)
                        OutlinedButton(
                            onClick = {
                                addingTailnet = true
                                scope.launch {
                                    runCatching { syncManager.tsnet.addTailnet() }
                                        .onSuccess { entity ->
                                            pendingAutoOpenTailnetId = entity.id
                                            addingTailnet = false
                                        }
                                        .onFailure { err ->
                                            addingTailnet = false
                                            Toast.makeText(
                                                context,
                                                err.message ?: "Failed to add tailnet",
                                                Toast.LENGTH_SHORT,
                                            ).show()
                                        }
                                }
                            },
                            enabled = !addingTailnet,
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                        ) {
                            Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(16.dp), tint = T3Colors.Accent)
                            Spacer(Modifier.size(4.dp))
                            Text(if (addingTailnet) "Starting…" else "Add Tailnet", color = T3Colors.Accent)
                        }
                    }
                    Text(
                        text = "Runs userspace Tailscale inside T3 without Android's VPN slot — NordVPN stays on and you can connect multiple tailnets (work + personal) simultaneously.",
                        style = MaterialTheme.typography.bodySmall,
                        color = T3Colors.Muted,
                    )
                    if (!tsnetHelperError.isNullOrBlank()) {
                        Text(
                            text = tsnetHelperError.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = T3Colors.Destructive,
                        )
                    }
                    for (tn in tailnets) {
                        TailnetRow(
                            entity = tn,
                            runtime = tailnetRuntimes[tn.id],
                            onOpenLogin = { url ->
                                runCatching {
                                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                                }.onFailure {
                                    Toast.makeText(context, "Could not open browser", Toast.LENGTH_SHORT).show()
                                }
                            },
                            onRetryLogin = {
                                pendingAutoOpenTailnetId = tn.id
                                scope.launch { syncManager.tsnet.triggerLogin(tn.id) }
                            },
                            onRemove = {
                                scope.launch { syncManager.tsnet.removeTailnet(tn.id, logout = true) }
                            },
                        )
                    }
                }
            }

            // Add Server Card
            item(key = "add_server") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(T3Colors.Surface)
                        .border(1.dp, T3Colors.Border, RoundedCornerShape(14.dp))
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text("Add Server (Direct / Tailscale)", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = "Paste a full pairing URL from `t3 pair`, or enter a server URL and pairing token.",
                        style = MaterialTheme.typography.bodySmall,
                        color = T3Colors.Muted,
                    )
                    OutlinedTextField(
                        value = urlInput,
                        onValueChange = { urlInput = it; pairError = null },
                        label = { Text("Server URL or Pairing Link") },
                        placeholder = { Text("https://hetz.ts.net:8443/pair#token=…") },
                        singleLine = true,
                        trailingIcon = {
                            IconButton(
                                onClick = {
                                    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                    val pasted = cm?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.trim()
                                    if (!pasted.isNullOrBlank()) {
                                        urlInput = pasted
                                        pairError = null
                                    } else {
                                        Toast.makeText(context, "Clipboard is empty", Toast.LENGTH_SHORT).show()
                                    }
                                },
                            ) {
                                Icon(Icons.Outlined.ContentPaste, contentDescription = "Paste pairing link", tint = T3Colors.Accent)
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = tokenInput,
                        onValueChange = { tokenInput = it; pairError = null },
                        label = { Text("Pairing Token (optional if in URL)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = labelInput,
                        onValueChange = { labelInput = it },
                        label = { Text("Display Name (optional)") },
                        placeholder = { Text("hetz, Mac, etc.") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (pairError != null) {
                        Text(
                            text = pairError.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = T3Colors.Destructive,
                        )
                    }
                    Button(
                        onClick = {
                            if (urlInput.isBlank()) return@Button
                            pairing = true
                            pairError = null
                            scope.launch {
                                runCatching {
                                    syncManager.addServer(urlInput, tokenInput, labelInput)
                                }.onSuccess { env ->
                                    urlInput = ""
                                    tokenInput = ""
                                    labelInput = ""
                                    pairing = false
                                    Toast.makeText(context, "Paired ${env.label}", Toast.LENGTH_SHORT).show()
                                }.onFailure { err ->
                                    pairing = false
                                    pairError = err.message ?: "Pairing failed"
                                }
                            }
                        },
                        enabled = !pairing && urlInput.isNotBlank(),
                        modifier = Modifier.fillMaxWidth(),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = T3Colors.Accent,
                            contentColor = Color(0xFF042016),
                        ),
                    ) {
                        Text(if (pairing) "Pairing…" else "Connect Server")
                    }
                }
            }

            // Connected servers
            if (environments.isNotEmpty()) {
                item(key = "servers_header") {
                    Text("Configured Servers", style = MaterialTheme.typography.titleMedium)
                }
                items(environments, key = { it.id }) { env ->
                    val routeLabel = remember(env.baseUrl, env.tailnetId, tailnetRuntimes) {
                        syncManager.tsnet.routeLabelFor(env.baseUrl, env.tailnetId)
                    }
                    ServerStatusCard(
                        env = env,
                        routeLabel = routeLabel,
                        onForceResync = {
                            scope.launch { syncManager.forceResync(env.id) }
                            Toast.makeText(context, "Resyncing ${env.label}…", Toast.LENGTH_SHORT).show()
                        },
                        onRemove = {
                            scope.launch { syncManager.removeServer(env.id) }
                        },
                    )
                }
            }

            // Background sync & notifications preferences
            item(key = "sync_prefs") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(T3Colors.Surface)
                        .border(1.dp, T3Colors.Border, RoundedCornerShape(14.dp))
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text("Background Sync & Alerts", style = MaterialTheme.typography.titleMedium)

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
                            Text("Always-on background sync", style = MaterialTheme.typography.bodyMedium)
                            Text(
                                "Keeps a live compressed WebSocket in a silent foreground service for 0ms open and instant notifications.",
                                style = MaterialTheme.typography.bodySmall,
                                color = T3Colors.Muted,
                            )
                        }
                        Switch(
                            checked = prefs.alwaysOnSyncEnabled,
                            onCheckedChange = { enabled ->
                                scope.launch { syncManager.preferences.setAlwaysOnSync(enabled) }
                            },
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
                            Text("Agent notifications", style = MaterialTheme.typography.bodyMedium)
                            Text(
                                "Notify when a run completes or needs approval / answers.",
                                style = MaterialTheme.typography.bodySmall,
                                color = T3Colors.Muted,
                            )
                        }
                        Switch(
                            checked = prefs.notificationsEnabled,
                            onCheckedChange = { enabled ->
                                scope.launch { syncManager.preferences.setNotificationsEnabled(enabled) }
                            },
                        )
                    }

                    if (!ignoringBatteryOpt) {
                        OutlinedButton(
                            onClick = {
                                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                                    data = Uri.parse("package:${context.packageName}")
                                }
                                runCatching { context.startActivity(intent) }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text("Allow Unrestricted Battery for 24/7 Sync", color = T3Colors.Accent)
                        }
                    } else {
                        Text(
                            "Battery optimization: Unrestricted (ideal for 24/7 sync)",
                            style = MaterialTheme.typography.labelSmall,
                            color = T3Colors.Accent,
                        )
                    }
                }
            }

            item(key = "app_updates") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(T3Colors.Surface)
                        .border(1.dp, T3Colors.Border, RoundedCornerShape(14.dp))
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text("App Updates", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = "Installed version: v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
                        style = MaterialTheme.typography.bodySmall,
                        color = T3Colors.Muted,
                    )
                    if (updateStatus != null) {
                        Text(
                            text = updateStatus.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = if (availableRelease?.isNewer == true) T3Colors.Accent else T3Colors.Muted,
                        )
                    }
                    if (downloadingProgress >= 0f) {
                        LinearProgressIndicator(
                            progress = { downloadingProgress },
                            color = T3Colors.Accent,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(
                            onClick = {
                                checkingUpdate = true
                                updateStatus = "Checking GitHub Releases…"
                                scope.launch {
                                    runCatching { syncManager.appUpdater.checkForUpdate() }
                                        .onSuccess { rel ->
                                            availableRelease = rel
                                            updateStatus = when {
                                                rel == null -> "No Android releases published yet."
                                                rel.isNewer -> "Update available: v${rel.versionName}"
                                                else -> "You're up to date (v${rel.versionName})."
                                            }
                                            checkingUpdate = false
                                        }
                                        .onFailure { err ->
                                            updateStatus = err.message ?: "Update check failed"
                                            checkingUpdate = false
                                        }
                                }
                            },
                            enabled = !checkingUpdate && downloadingProgress < 0f,
                            modifier = Modifier.weight(1f),
                        ) {
                            Text(if (checkingUpdate) "Checking…" else "Check for Updates", color = T3Colors.Foreground)
                        }
                        val release = availableRelease
                        if (release != null && release.isNewer) {
                            Button(
                                onClick = {
                                    downloadingProgress = 0f
                                    updateStatus = "Downloading v${release.versionName}…"
                                    scope.launch {
                                        runCatching {
                                            syncManager.appUpdater.downloadAndInstall(release) { p ->
                                                downloadingProgress = p
                                            }
                                        }.onSuccess {
                                            downloadingProgress = -1f
                                            updateStatus = "Installer opened for v${release.versionName}"
                                        }.onFailure { err ->
                                            downloadingProgress = -1f
                                            updateStatus = err.message ?: "Download failed"
                                        }
                                    }
                                },
                                enabled = downloadingProgress < 0f,
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = T3Colors.Accent,
                                    contentColor = Color(0xFF042016),
                                ),
                            ) {
                                Text("Install v${release.versionName}")
                            }
                        }
                    }
                }
            }

            item(key = "bottom_spacer") {
                Spacer(Modifier.height(24.dp))
            }
        }
    }
}

@Composable
private fun TailnetRow(
    entity: TailnetEntity,
    runtime: TailnetRuntimeState?,
    onOpenLogin: (String) -> Unit,
    onRetryLogin: () -> Unit,
    onRemove: () -> Unit,
) {
    val status = runtime?.status ?: "starting"
    val dotColor = when (status) {
        "running" -> T3Colors.Accent
        "error" -> T3Colors.Destructive
        else -> T3Colors.Warning
    }
    val displayTitle = runtime?.tailnetName?.ifBlank { null }
        ?: entity.tailnetName?.ifBlank { null }
        ?: entity.label
    val suffix = runtime?.magicDnsSuffix?.ifBlank { null } ?: entity.magicDnsSuffix
    val selfIp = runtime?.selfIp?.ifBlank { null } ?: entity.selfIp

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(T3Colors.Background)
            .border(1.dp, T3Colors.Border, RoundedCornerShape(10.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.weight(1f),
            ) {
                Box(
                    modifier = Modifier
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(dotColor),
                )
                Column {
                    Text(
                        text = displayTitle,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = when (status) {
                            "running" -> listOfNotNull("Connected", selfIp, suffix).joinToString(" · ")
                            "needs_login" -> "Sign in required"
                            "starting" -> "Connecting to Tailscale…"
                            "error" -> runtime?.lastError ?: "Connection error"
                            else -> status
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = if (status == "running") T3Colors.Accent else T3Colors.Muted,
                    )
                }
            }
            IconButton(onClick = onRemove, modifier = Modifier.size(32.dp)) {
                Icon(Icons.Outlined.Delete, "Remove tailnet", tint = T3Colors.Destructive, modifier = Modifier.size(18.dp))
            }
        }

        val authUrl = runtime?.authUrl
        if (status == "needs_login") {
            if (!authUrl.isNullOrBlank()) {
                Button(
                    onClick = { onOpenLogin(authUrl) },
                    modifier = Modifier.fillMaxWidth(),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = T3Colors.Accent,
                        contentColor = Color(0xFF042016),
                    ),
                ) {
                    Icon(Icons.Outlined.OpenInBrowser, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.size(6.dp))
                    Text("Sign in with Tailscale")
                }
            } else {
                OutlinedButton(
                    onClick = onRetryLogin,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("Request Sign-in Link…", color = T3Colors.Foreground)
                }
            }
        }
    }
}

@Composable
private fun ServerStatusCard(
    env: EnvironmentEntity,
    routeLabel: String?,
    onForceResync: () -> Unit,
    onRemove: () -> Unit,
) {
    val stateColor = when (env.connectionState) {
        "connected" -> T3Colors.Accent
        "auth_error" -> T3Colors.Destructive
        else -> T3Colors.Warning
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(T3Colors.Surface)
            .border(1.dp, T3Colors.Border, RoundedCornerShape(12.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(env.label, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                Text(
                    env.baseUrl,
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = T3Colors.Muted,
                )
            }
            Row {
                IconButton(onClick = onForceResync) {
                    Icon(Icons.Outlined.Refresh, "Force resync", tint = T3Colors.Muted, modifier = Modifier.size(20.dp))
                }
                IconButton(onClick = onRemove) {
                    Icon(Icons.Outlined.Delete, "Remove server", tint = T3Colors.Destructive, modifier = Modifier.size(20.dp))
                }
            }
        }
        Text(
            text = buildString {
                append(env.connectionState.replace('_', ' ').replaceFirstChar { it.uppercase() })
                if (!routeLabel.isNullOrBlank()) append(" · via $routeLabel")
                env.lastShellSequence?.let { append(" · seq #$it") }
                append(if (env.supportsBatchSync) " · batch sync" else " · compat sync")
            },
            style = MaterialTheme.typography.labelSmall,
            color = stateColor,
        )
        if (!env.lastError.isNullOrBlank()) {
            Text(env.lastError, style = MaterialTheme.typography.bodySmall, color = T3Colors.Destructive)
        }
    }
}
