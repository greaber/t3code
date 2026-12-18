package codes.t3.android.ui.settings

import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.material.icons.outlined.FileOpen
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
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import codes.t3.android.BuildConfig
import codes.t3.android.data.EnvironmentEntity
import codes.t3.android.data.T3UserPreferences
import codes.t3.android.data.TailnetEntity
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3LinkNative
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.tailnet.TailnetRuntimeState
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    syncManager: T3SyncManager,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val db = syncManager.db
    val environments by remember(db) { db.environments().observeAll() }
        .collectAsStateWithLifecycle(initialValue = emptyList())
    val currentLists by syncManager.currentLists.collectAsStateWithLifecycle()
    val tailnets by remember(db) { db.tailnets().observeAll() }
        .collectAsStateWithLifecycle(initialValue = emptyList())
    val tailnetRuntimes by syncManager.tsnet.runtimeStates.collectAsStateWithLifecycle()
    val tsnetHelperError by syncManager.tsnet.helperError.collectAsStateWithLifecycle()
    val prefs by syncManager.preferences.flow.collectAsStateWithLifecycle(initialValue = T3UserPreferences())
    val t3LinkBaseUrl by syncManager.t3LinkBaseUrl.collectAsStateWithLifecycle()
    val t3LinkStatus by syncManager.t3LinkStatus.collectAsStateWithLifecycle()
    val t3LinkError by syncManager.t3LinkError.collectAsStateWithLifecycle()

    var linkConfigInput by remember { mutableStateOf("") }
    var applyingLink by remember { mutableStateOf(false) }
    var syncingCluster by remember { mutableStateOf(false) }
    var linkFeedback by remember { mutableStateOf<String?>(null) }

    val importPhoneJsonLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        runCatching {
            context.contentResolver.openInputStream(uri)?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
                ?.trim()
                .orEmpty()
        }.onSuccess { text ->
            if (text.isNotBlank()) {
                linkConfigInput = text
                linkFeedback = "Loaded config JSON (${text.length} bytes). Tap Save & Connect."
            } else {
                Toast.makeText(context, "Selected file is empty", Toast.LENGTH_SHORT).show()
            }
        }.onFailure { err ->
            linkFeedback = err.message ?: "Failed reading config file"
        }
    }

    LaunchedEffect(Unit) {
        syncManager.refreshT3LinkStatus()
    }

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
    val availableRelease by syncManager.appUpdater.checks.available.collectAsStateWithLifecycle()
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
            // Post-Quantum Mesh (t3-link) Card
            item(key = "t3_link_mesh") {
                val hasSavedConfig = prefs.t3LinkConfigJson.isNotBlank()
                val statusColor = when {
                    t3LinkStatus.connected -> T3Colors.Accent
                    t3LinkError != null -> T3Colors.Destructive
                    t3LinkBaseUrl != null -> T3Colors.Warning
                    else -> T3Colors.Muted
                }
                val statusSummary = when {
                    t3LinkStatus.connected -> buildString {
                        append("Connected")
                        t3LinkStatus.transport?.let { append(" · $it") }
                        t3LinkStatus.rttMs?.let { append(" · ${it}ms") }
                        t3LinkStatus.negotiatedKx?.let { append(" · $it") }
                        if (t3LinkStatus.knownNodes > 0) append(" · ${t3LinkStatus.knownNodes} nodes")
                        if (t3LinkStatus.pendingOutbox > 0) append(" · ${t3LinkStatus.pendingOutbox} queued")
                    }
                    t3LinkBaseUrl != null -> "Connecting to hub… (QUIC + TLS/TCP fallback)"
                    hasSavedConfig -> "Configured (stopped)"
                    else -> "Not configured"
                }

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
                        Text("t3-link Mesh (PQ QUIC)", style = MaterialTheme.typography.titleMedium)
                        IconButton(
                            onClick = { syncManager.refreshT3LinkStatus() },
                            modifier = Modifier.size(32.dp),
                        ) {
                            Icon(
                                Icons.Outlined.Refresh,
                                contentDescription = "Refresh t3-link status",
                                tint = T3Colors.Muted,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                    Text(
                        text = "Scan a `t3-link pair-invite` QR code with your camera, paste the one-time `t3code://link-pair?...` link, or import `phone.json` to connect to all cluster hosts over post-quantum QUIC without a VPN slot.",
                        style = MaterialTheme.typography.bodySmall,
                        color = T3Colors.Muted,
                    )
                    Text(
                        text = statusSummary,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = statusColor,
                    )
                    if (!t3LinkError.isNullOrBlank()) {
                        Text(
                            text = t3LinkError.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = T3Colors.Destructive,
                        )
                    } else if (!t3LinkStatus.lastError.isNullOrBlank() && !t3LinkStatus.connected) {
                        Text(
                            text = t3LinkStatus.lastError.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = T3Colors.Warning,
                        )
                    }
                    OutlinedTextField(
                        value = linkConfigInput,
                        onValueChange = { linkConfigInput = it; linkFeedback = null },
                        label = {
                            Text(if (hasSavedConfig) "Replace invite link or phone.json (key hidden)" else "Pairing Link or phone.json")
                        },
                        placeholder = {
                            Text(
                                if (hasSavedConfig) "Saved config active — paste a new link or JSON to rotate"
                                else "t3code://link-pair?hub=...&pin=...&code=...",
                            )
                        },
                        minLines = 3,
                        maxLines = 6,
                        textStyle = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                        trailingIcon = {
                            Column {
                                IconButton(
                                    onClick = {
                                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                        val pasted = cm?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.trim()
                                        if (!pasted.isNullOrBlank()) {
                                            linkConfigInput = pasted
                                            linkFeedback = null
                                        } else {
                                            Toast.makeText(context, "Clipboard is empty", Toast.LENGTH_SHORT).show()
                                        }
                                    },
                                ) {
                                    Icon(Icons.Outlined.ContentPaste, contentDescription = "Paste phone.json", tint = T3Colors.Accent)
                                }
                                IconButton(
                                    onClick = {
                                        importPhoneJsonLauncher.launch(arrayOf("application/json", "text/plain", "*/*"))
                                    },
                                ) {
                                    Icon(Icons.Outlined.FileOpen, contentDescription = "Import phone.json file", tint = T3Colors.Accent)
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (!linkFeedback.isNullOrBlank()) {
                        Text(
                            text = linkFeedback.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = T3Colors.Muted,
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = {
                                if (linkConfigInput.isBlank()) return@Button
                                applyingLink = true
                                linkFeedback = null
                                scope.launch {
                                    syncManager.applyT3LinkConfig(linkConfigInput)
                                        .onSuccess {
                                            linkConfigInput = ""
                                            linkFeedback = "t3-link started; discovering cluster nodes…"
                                            Toast.makeText(context, "t3-link connected", Toast.LENGTH_SHORT).show()
                                        }
                                        .onFailure { err ->
                                            ensureActive()
                                            linkFeedback = err.message ?: "Failed starting t3-link"
                                        }
                                    applyingLink = false
                                }
                            },
                            enabled = !applyingLink && linkConfigInput.isNotBlank(),
                            modifier = Modifier.weight(1f),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = T3Colors.Accent,
                                contentColor = Color(0xFF042016),
                            ),
                        ) {
                            Text(
                                when {
                                    applyingLink && T3LinkNative.isPairInviteUri(linkConfigInput) -> "Pairing…"
                                    applyingLink -> "Starting…"
                                    T3LinkNative.isPairInviteUri(linkConfigInput) -> "Pair & Connect"
                                    else -> "Save & Connect"
                                },
                            )
                        }
                        if (hasSavedConfig || t3LinkBaseUrl != null) {
                            OutlinedButton(
                                onClick = {
                                    applyingLink = true
                                    scope.launch {
                                        syncManager.applyT3LinkConfig("")
                                        linkConfigInput = ""
                                        linkFeedback = "t3-link disabled and saved config cleared."
                                        applyingLink = false
                                    }
                                },
                                enabled = !applyingLink,
                            ) {
                                Text("Disable", color = T3Colors.Destructive)
                            }
                        }
                    }
                    if (t3LinkBaseUrl != null) {
                        OutlinedButton(
                            onClick = {
                                syncingCluster = true
                                scope.launch {
                                    syncManager.syncClusterNodes()
                                        .onSuccess { count ->
                                            linkFeedback = if (count == 0) {
                                                "Connected catalog is empty yet — wait a moment and retry."
                                            } else {
                                                "Synced $count cluster node(s)."
                                            }
                                        }
                                        .onFailure { err ->
                                            ensureActive()
                                            linkFeedback = err.message ?: "Cluster sync failed"
                                        }
                                    syncingCluster = false
                                }
                            },
                            enabled = !syncingCluster,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(
                                if (syncingCluster) "Syncing Cluster Nodes…" else "Sync Cluster Nodes",
                                color = T3Colors.Accent,
                            )
                        }
                    }
                }
            }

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
                                            ensureActive()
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
                    val destination = remember(urlInput) {
                        runCatching { T3AuthClient.parseServerInput(urlInput).baseUrl }.getOrNull()
                    }
                    if (destination != null) {
                        Text("Connect to $destination", style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
                    }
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
                                    ensureActive()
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
                        currentList = env.id in currentLists && env.lastShellSequence != null,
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
                            Text("Live background sync", style = MaterialTheme.typography.bodyMedium)
                            Text(
                                "Keep servers connected while Android allows it. Periodic checks continue when live sync stops or is off.",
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
                                "Notify when a thread needs your input or has finished working.",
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
                            Text("Allow unrestricted battery use", color = T3Colors.Accent)
                        }
                    } else {
                        Text(
                            "Battery use is unrestricted",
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
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f).padding(end = 12.dp)) {
                            Text("Check automatically", style = MaterialTheme.typography.bodyMedium)
                            Text(
                                "Check GitHub when the app opens. You choose when to download and install.",
                                style = MaterialTheme.typography.bodySmall,
                                color = T3Colors.Muted,
                            )
                        }
                        Switch(
                            checked = prefs.automaticUpdateChecks,
                            onCheckedChange = { enabled ->
                                scope.launch { syncManager.preferences.setAutomaticUpdateChecks(enabled) }
                            },
                        )
                    }
                    val status = updateStatus ?: availableRelease?.let { "Update available: v${it.versionName}" }
                    if (status != null) {
                        Text(
                            text = status,
                            style = MaterialTheme.typography.bodySmall,
                            color = if (updateStatus == null && availableRelease != null) T3Colors.Accent else T3Colors.Muted,
                        )
                    }
                    if (downloadingProgress > 0f) {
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
                                    runCatching { syncManager.appUpdater.checks.check(manual = true) }
                                        .onSuccess { rel ->
                                            updateStatus = when {
                                                rel == null -> "No Android releases published yet."
                                                rel.isNewer -> null
                                                else -> "You're up to date (v${rel.versionName})."
                                            }
                                            checkingUpdate = false
                                        }
                                        .onFailure { err ->
                                            ensureActive()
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
                                    updateStatus = "Preparing v${release.versionName}…"
                                    scope.launch {
                                        runCatching {
                                            syncManager.appUpdater.downloadAndInstall(release) { p ->
                                                if (p == 0f) updateStatus = "Downloading v${release.versionName}…"
                                                downloadingProgress = p
                                            }
                                        }.onSuccess {
                                            downloadingProgress = -1f
                                            updateStatus = "Installer opened for v${release.versionName}"
                                        }.onFailure { err ->
                                            ensureActive()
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
    currentList: Boolean,
    routeLabel: String?,
    onForceResync: () -> Unit,
    onRemove: () -> Unit,
) {
    val stateColor = when (env.connectionState) {
        "connected" -> if (currentList) T3Colors.Accent else T3Colors.Warning
        "auth_error" -> T3Colors.Destructive
        "asleep" -> T3Colors.Muted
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
                if (env.connectionState == "connected" && !currentList) append(" · cached list")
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
