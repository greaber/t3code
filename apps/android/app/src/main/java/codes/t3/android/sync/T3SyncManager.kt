package codes.t3.android.sync

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import androidx.room.withTransaction
import codes.t3.android.data.EnvironmentEntity
import codes.t3.android.data.OutboxEntity
import codes.t3.android.data.ProjectEntity
import codes.t3.android.data.T3Database
import codes.t3.android.data.T3Preferences
import codes.t3.android.protocol.AudioPrompt
import codes.t3.android.protocol.FilesystemBrowseResult
import codes.t3.android.protocol.ProviderOptionSelection
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3Commands
import codes.t3.android.protocol.T3LinkNative
import codes.t3.android.protocol.T3LinkStatus
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.protocol.T3RpcMethods
import codes.t3.android.protocol.ThreadLaunchAttempt
import codes.t3.android.protocol.ThreadLaunchDraft
import codes.t3.android.protocol.WorkspaceCatalog
import codes.t3.android.tailnet.TsnetManager
import codes.t3.android.update.AppUpdater
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.net.URLEncoder
import okhttp3.OkHttpClient
import okhttp3.Request

data class ClusterMirrorSearchHit(
    val nodeId: String,
    val nodeLabel: String,
    val threadId: String,
    val title: String,
    val snippet: String,
    val updatedUnixMs: Long,
)

data class MirrorResumeResult(
    val threadId: String,
    val projectId: String,
    val created: Boolean,
    val branch: String?,
    val bundleApplied: Boolean,
)

data class ProjectFileEntry(
    val path: String,
    val kind: String, // "file" | "directory"
)

data class PullRequestCheckItem(
    val name: String,
    val status: String,
)

data class PullRequestInfo(
    val title: String,
    val state: String,
    val headRef: String?,
    val baseRef: String?,
    val checks: List<PullRequestCheckItem>,
)

class T3SyncManager(private val appContext: Context) {
    val db: T3Database = T3Database.get(appContext)
    val preferences: T3Preferences = T3Preferences(appContext)
    val notifier: T3Notifier = T3Notifier(appContext)

    val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS) // WebSockets stay open indefinitely
        .writeTimeout(15, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    val tsnet: TsnetManager = TsnetManager(
        appContext = appContext,
        db = db,
        baseHttpClient = httpClient,
        onTailnetReady = { wakeAll() },
    )

    val authClient: T3AuthClient = T3AuthClient(
        httpClientForUrl = { url, tailnetId -> tsnet.httpClientFor(url, tailnetId) },
    )
    val appUpdater: AppUpdater = AppUpdater(appContext, httpClient)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val sessionsReady = CompletableDeferred<Unit>()
    private val sessions = ConcurrentHashMap<String, EnvironmentSyncSession>()

    private data class CachedWorkspaceCatalog(
        val catalog: WorkspaceCatalog,
        val fetchedAtMs: Long,
    )

    private val workspaceCatalogCache = ConcurrentHashMap<String, CachedWorkspaceCatalog>()

    @Volatile
    private var focusedEnvId: String? = null

    @Volatile
    private var focusedThreadId: String? = null

    private val _currentLists = MutableStateFlow(emptySet<String>())
    val currentLists = _currentLists.asStateFlow()

    private val _connectionSummary = MutableStateFlow(0 to 0)
    val connectionSummary: StateFlow<Pair<Int, Int>> = _connectionSummary.asStateFlow()

    private val _t3LinkBaseUrl = MutableStateFlow<String?>(null)
    val t3LinkBaseUrl: StateFlow<String?> = _t3LinkBaseUrl.asStateFlow()

    private val _t3LinkStatus = MutableStateFlow(T3LinkStatus())
    val t3LinkStatus: StateFlow<T3LinkStatus> = _t3LinkStatus.asStateFlow()

    private val _t3LinkError = MutableStateFlow<String?>(null)
    val t3LinkError: StateFlow<String?> = _t3LinkError.asStateFlow()

    @Volatile
    private var started = false

    fun start() {
        if (started) return
        started = true
        tsnet.start()
        registerNetworkCallback()
        scope.launch {
            val savedLinkConfig = preferences.current().t3LinkConfigJson
            if (savedLinkConfig.isNotBlank()) {
                T3LinkNative.start(savedLinkConfig)
                    .onSuccess { url ->
                        _t3LinkBaseUrl.value = url
                        _t3LinkError.value = null
                        refreshT3LinkStatus()
                        wakeAll()
                        syncClusterNodesAfterConnect()
                    }
                    .onFailure { err ->
                        _t3LinkError.value = err.message ?: "Failed to start t3-link"
                        _t3LinkStatus.value = T3LinkStatus(lastError = _t3LinkError.value)
                    }
            }
        }
        scope.launch {
            db.environments().observeEnabledIds().distinctUntilChanged().collect { ids ->
                reconcileSessions(ids.toSet())
                sessionsReady.complete(Unit)
            }
        }
    }

    suspend fun applyT3LinkConfig(configOrInvite: String): Result<String?> = withContext(Dispatchers.IO) {
        val trimmed = configOrInvite.trim()
        if (trimmed.isEmpty()) {
            preferences.setT3LinkConfigJson("")
            stopT3Link()
            return@withContext Result.success(null)
        }
        val resolvedJson = if (T3LinkNative.isPairInviteUri(trimmed)) {
            val claimed = T3LinkNative.claimInvite(trimmed)
            claimed.getOrElse { err ->
                _t3LinkError.value = err.message ?: "Failed redeeming t3-link pairing invite"
                _t3LinkStatus.value = T3LinkNative.status()
                return@withContext Result.failure(err)
            }
        } else {
            trimmed
        }
        val startResult = T3LinkNative.start(resolvedJson)
        startResult
            .onSuccess { url ->
                preferences.setT3LinkConfigJson(resolvedJson)
                _t3LinkBaseUrl.value = url
                _t3LinkError.value = null
                refreshT3LinkStatus()
                wakeAll()
                scope.launch { syncClusterNodesAfterConnect() }
            }
            .onFailure { err ->
                _t3LinkError.value = err.message ?: "Failed to start t3-link"
                _t3LinkStatus.value = T3LinkNative.status()
            }
            .map { url -> url as String? }
    }

    fun refreshT3LinkStatus(): T3LinkStatus {
        val st = T3LinkNative.status()
        _t3LinkStatus.value = st
        return st
    }

    suspend fun syncClusterNodes(): Result<Int> = withContext(Dispatchers.IO) {
        val baseUrl = _t3LinkBaseUrl.value
            ?: return@withContext Result.failure(IllegalStateException("t3-link is not running"))
        runCatching {
            val request = Request.Builder()
                .url("${baseUrl.trimEnd('/')}/_cluster/nodes")
                .get()
                .header("Accept", "application/json")
                .build()
            httpClient.newCall(request).execute().use { response ->
                val body = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    throw IllegalStateException("Cluster catalog request failed (HTTP ${response.code})")
                }
                val root = T3AuthClient.DefaultJson.parseToJsonElement(body).jsonObject
                val nodes = root["nodes"] as? JsonArray ?: JsonArray(emptyList())
                var synced = 0
                for (elem in nodes) {
                    val obj = elem as? JsonObject ?: continue
                    val nodeId = obj["node_id"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                    if (nodeId.isEmpty()) continue
                    val label = obj["label"]?.jsonPrimitive?.contentOrNull?.trim()
                        ?.takeIf { it.isNotEmpty() } ?: nodeId
                    val status = obj["status"]?.jsonPrimitive?.contentOrNull
                    val envId = "t3link:$nodeId"
                    val existing = db.environments().getById(envId)
                    val initialState = if (status.equals("asleep", ignoreCase = true)) "asleep" else "connecting"
                    db.environments().upsert(
                        existing?.copy(
                            label = label,
                            baseUrl = "${T3LinkNative.SCHEME}$nodeId",
                            accessToken = T3LinkNative.CLUSTER_TOKEN_SENTINEL,
                        ) ?: EnvironmentEntity(
                            id = envId,
                            label = label,
                            baseUrl = "${T3LinkNative.SCHEME}$nodeId",
                            accessToken = T3LinkNative.CLUSTER_TOKEN_SENTINEL,
                            enabled = true,
                            connectionState = initialState,
                        ),
                    )
                    synced += 1
                }
                refreshT3LinkStatus()
                wakeAll()
                synced
            }
        }
    }

    private suspend fun syncClusterNodesAfterConnect() {
        repeat(15) {
            if (_t3LinkBaseUrl.value == null) return
            val st = refreshT3LinkStatus()
            if (st.connected && st.knownNodes > 0) {
                syncClusterNodes()
                return
            }
            delay(400L)
        }
        refreshT3LinkStatus()
    }

    fun stopT3Link() {
        T3LinkNative.stop()
        _t3LinkBaseUrl.value = null
        _t3LinkError.value = null
        _t3LinkStatus.value = T3LinkStatus()
    }

    private fun registerNetworkCallback() {
        val cm = appContext.getSystemService(ConnectivityManager::class.java) ?: return
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        runCatching {
            cm.registerNetworkCallback(
                request,
                object : ConnectivityManager.NetworkCallback() {
                    private var activeNetworkId: Long? = null

                    override fun onAvailable(network: Network) {
                        val handle = network.networkHandle
                        val changed = activeNetworkId != null && activeNetworkId != handle
                        activeNetworkId = handle
                        // Migrate the embedded QUIC socket in place across Wi-Fi <-> cellular handoffs
                        // and refresh tsnet DNS. Keep `t3link:` loopback sockets open instead of bouncing them.
                        T3LinkNative.rebindNetwork()
                        refreshT3LinkStatus()
                        tsnet.updateSystemDns()
                        for ((id, session) in sessions) {
                            if (changed && !id.startsWith("t3link:")) {
                                session.triggerReconnectNow()
                            } else {
                                session.wakeNow()
                            }
                        }
                    }

                    override fun onLinkPropertiesChanged(
                        network: Network,
                        linkProperties: LinkProperties,
                    ) {
                        tsnet.updateSystemDns()
                    }

                    override fun onCapabilitiesChanged(
                        network: Network,
                        caps: NetworkCapabilities,
                    ) {
                        if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) {
                            T3LinkNative.rebindNetwork()
                            sessions.values.forEach { it.wakeNow() }
                        }
                    }
                },
            )
        }
    }

    private fun reconcileSessions(enabledIds: Set<String>) {
        // Stop removed or disabled sessions
        for ((id, session) in sessions.entries.toList()) {
            if (id !in enabledIds) {
                session.stop()
                sessions.remove(id)
            }
        }

        // Start newly added environments immediately
        for (envId in enabledIds) {
            sessions.computeIfAbsent(envId) { id ->
                EnvironmentSyncSession(
                    envId = id,
                    db = db,
                    httpClientForEnv = { e ->
                        if (T3LinkNative.isVirtualUrl(e.baseUrl)) httpClient
                        else tsnet.httpClientFor(e.baseUrl, e.tailnetId)
                    },
                    authClient = authClient,
                    notifier = notifier,
                    isNotificationsEnabled = { preferences.current().notificationsEnabled },
                    focusedThreadProvider = { focusedEnvId to focusedThreadId },
                    onConnectionCountChanged = { updateConnectionSummary() },
                    resolveBaseUrl = { raw -> T3LinkNative.resolveBaseUrl(raw, _t3LinkBaseUrl.value) },
                ).also { session ->
                    if (focusedEnvId == id) {
                        session.setFocusedThread(focusedThreadId)
                    }
                    session.start()
                }
            }
        }
        updateConnectionSummary()
    }

    @Synchronized
    private fun updateConnectionSummary() {
        val total = sessions.size
        val connected = sessions.values.count { it.isConnected() }
        _connectionSummary.value = connected to total
        _currentLists.value = sessions.filterValues { it.hasCurrentList() }.keys
    }

    fun wakeAll() {
        sessions.values.forEach { it.wakeNow() }
    }

    /** Return the IDs of servers that could not confirm their list. */
    suspend fun refresh(includeArchived: Boolean = false, skipCurrent: Boolean = false): List<String> = coroutineScope {
        sessionsReady.await()
        db.environments().getEnabledIds().map { id ->
            async {
                val session = sessions[id] ?: return@async id
                if (skipCurrent && !includeArchived && session.hasLiveList()) return@async null
                if (session.refresh(includeArchived)) null else id
            }
        }.awaitAll().filterNotNull()
    }

    suspend fun loadOlder(envId: String, threadId: String, cursor: String) {
        val session = sessions[envId] ?: error("Server is not connected")
        session.loadOlder(threadId, cursor)
    }

    fun refreshBadges() {
        sessions.values.forEach { it.refreshBadges() }
    }

    fun reloadThread(envId: String, threadId: String) {
        sessions[envId]?.reloadThread(threadId)
    }

    fun setFocusedThread(envId: String?, threadId: String?) {
        focusedEnvId = envId
        focusedThreadId = threadId
        for ((id, session) in sessions) {
            session.setFocusedThread(if (id == envId) threadId else null)
        }
        if (envId != null && threadId != null) {
            scope.launch {
                runCatching { dispatchCommand(envId, T3Commands.visitThread(threadId)) }
            }
        }
    }

    suspend fun addServer(
        rawUrl: String,
        rawToken: String,
        customLabel: String = "",
        tailnetId: String? = null,
    ): EnvironmentEntity {
        val paired = authClient.pair(rawUrl, rawToken, customLabel, tailnetId)
        val env = EnvironmentEntity(
            id = "env:${UUID.randomUUID()}",
            label = paired.label,
            baseUrl = paired.baseUrl,
            accessToken = paired.accessToken,
            enabled = true,
            tailnetId = tailnetId,
            connectionState = "connecting",
        )
        db.environments().upsert(env)
        return env
    }

    suspend fun removeServer(envId: String) {
        sessions.remove(envId)?.stop()
        db.environments().deleteById(envId)
        db.projects().deleteByEnvironment(envId)
        db.threads().deleteByEnvironment(envId)
        db.threadItems().deleteByEnvironment(envId)
        db.pendingRequests().deleteByEnvironment(envId)
        db.outbox().deleteByEnvironment(envId)
        updateConnectionSummary()
    }

    suspend fun forceResync(envId: String) {
        db.environments().updateShellSequence(envId, null)
        sessions[envId]?.triggerReconnectNow()
    }

    /**
     * Local-first send: writes to the Room outbox immediately so sending works seamlessly even
     * offline or mid-reconnect, and flushes over the live socket in milliseconds.
     */
    suspend fun sendMessage(
        envId: String,
        threadId: String,
        text: String,
        dispatchMode: String = "start_immediately",
        targetRunId: String? = null,
        modelSelectionJson: String? = null,
    ) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        val entry = OutboxEntity(
            commandId = T3Commands.newCommandId(),
            environmentId = envId,
            threadId = threadId,
            messageId = T3Commands.newMessageId(),
            text = trimmed,
            dispatchMode = dispatchMode,
            targetRunId = targetRunId,
            modelSelectionJson = modelSelectionJson,
            status = "pending",
        )
        db.outbox().upsert(entry)
        sessions[envId]?.notifyOutboxChanged()
    }

    suspend fun retryOutboxMessage(commandId: String, envId: String) {
        db.outbox().updateStatus(commandId, "pending", null)
        sessions[envId]?.notifyOutboxChanged()
    }

    suspend fun cancelOutboxMessage(commandId: String) {
        db.outbox().delete(commandId)
    }

    suspend fun stopThread(envId: String, threadId: String, activeRunId: String?) {
        val cmd = if (!activeRunId.isNullOrBlank()) {
            T3Commands.runInterrupt(threadId, activeRunId)
        } else {
            T3Commands.threadStop(threadId)
        }
        dispatchCommand(envId, cmd)
    }

    suspend fun respondApproval(
        envId: String,
        threadId: String,
        requestId: String,
        decision: String,
        feedback: String? = null,
    ) {
        val receipt = dispatchCommand(envId, T3Commands.respondApproval(threadId, requestId, decision, feedback))
        if (receipt.isLiveReceipt()) {
            notifier.cancelPendingRequest(envId, threadId, requestId)
            sessions[envId]?.refreshBadges(threadId)
        }
    }

    suspend fun respondUserInput(
        envId: String,
        threadId: String,
        requestId: String,
        answers: JsonObject,
    ) {
        val receipt = dispatchCommand(envId, T3Commands.respondUserInput(threadId, requestId, answers))
        if (receipt.isLiveReceipt()) closeQuestion(envId, threadId, requestId, "completed")
    }

    suspend fun dismissUserInput(envId: String, threadId: String, requestId: String) {
        val receipt = dispatchCommand(envId, T3Commands.dismissUserInput(threadId, requestId))
        if (receipt.isLiveReceipt()) closeQuestion(envId, threadId, requestId, "cancelled")
    }

    // The command can be acknowledged before the thread stream catches up.
    private suspend fun closeQuestion(envId: String, threadId: String, requestId: String, status: String) {
        db.withTransaction {
            val request = db.pendingRequests().getById(envId, threadId, requestId) ?: return@withTransaction
            if (request.kind != "user_input") return@withTransaction
            if (request.status == "pending") {
                db.pendingRequests().upsert(request.copy(status = "resolved"))
            }
            val id = T3ProtocolParser.questionItemId(request.payloadJson) ?: return@withTransaction
            val item = db.threadItems().getById(envId, threadId, id) ?: return@withTransaction
            if (item.type == "user_input_request" && item.status in setOf("waiting", "pending", "running")) {
                db.threadItems().upsert(item.copy(status = status, title = T3ProtocolParser.questionTitle(status)))
            }
        }
        notifier.cancelPendingRequest(envId, threadId, requestId)
        sessions[envId]?.refreshBadges(threadId)
    }

    suspend fun renameThread(envId: String, threadId: String, newTitle: String) {
        if (newTitle.isBlank()) return
        dispatchCommand(envId, T3Commands.renameThread(threadId, newTitle))
    }

    suspend fun togglePin(envId: String, threadId: String, pin: Boolean) {
        dispatchCommand(envId, T3Commands.pinThread(threadId, pin))
    }

    suspend fun toggleArchive(envId: String, threadId: String, archive: Boolean) {
        dispatchCommand(envId, T3Commands.archiveThread(threadId, archive))
    }

    suspend fun toggleSettle(envId: String, threadId: String, settle: Boolean) {
        dispatchCommand(envId, T3Commands.settleThread(threadId, settle))
    }

    suspend fun setModelSelection(
        envId: String,
        threadId: String,
        instanceId: String,
        model: String,
        effort: ProviderOptionSelection? = null,
    ) {
        dispatchCommand(envId, T3Commands.setModelSelection(threadId, instanceId, model, effort))
    }

    suspend fun setRuntimeMode(envId: String, threadId: String, runtimeMode: String) {
        dispatchCommand(envId, T3Commands.setRuntimeMode(threadId, runtimeMode))
    }

    suspend fun setInteractionMode(envId: String, threadId: String, interactionMode: String) {
        dispatchCommand(envId, T3Commands.setInteractionMode(threadId, interactionMode))
    }

    internal suspend fun sendAudio(
        envId: String,
        threadId: String,
        text: String,
        optionsJson: String?,
        audio: AudioPrompt,
    ): Boolean {
        val session = sessions[envId] ?: error("Server is not connected")
        val result = session.submitAudio(audio, threadId, T3RpcMethods.DISPATCH_COMMAND) {
            audio.message(text, optionsJson)
        }
        return result["queued"]?.jsonPrimitive?.booleanOrNull == true
    }

    internal suspend fun launchThread(draft: ThreadLaunchDraft, attempt: ThreadLaunchAttempt, audio: AudioPrompt?): String {
        val session = sessions[draft.envId] ?: error("Server is not connected")
        val result = if (audio == null) {
            session.callRpc(T3RpcMethods.LAUNCH_THREAD, attempt.prepare(draft))
        } else {
            require(audio.model.instanceId == draft.instanceId && audio.model.model == draft.model)
            session.submitAudio(audio, draft.projectId, T3RpcMethods.LAUNCH_THREAD) { file ->
                attempt.prepare(draft.copy(audio = file))
            }
        }
        return result.jsonObject["threadId"]?.jsonPrimitive?.contentOrNull
            ?: throw IllegalStateException("Server did not return a threadId")
    }

    suspend fun fetchFullThreadDiff(envId: String, threadId: String): String {
        val payload = buildJsonObject {
            put("threadId", threadId)
        }
        val result = callRpc(envId, T3RpcMethods.GET_FULL_THREAD_DIFF, payload)
        val obj = result as? JsonObject ?: return ""
        return obj["diff"]?.jsonPrimitive?.contentOrNull
            ?: obj["patch"]?.jsonPrimitive?.contentOrNull
            ?: ""
    }

    suspend fun listProjectFiles(envId: String, cwd: String): List<ProjectFileEntry> {
        val payload = buildJsonObject {
            put("cwd", cwd)
        }
        val result = callRpc(envId, T3RpcMethods.PROJECTS_LIST_ENTRIES, payload)
        val entries = (result as? JsonObject)?.get("entries") as? JsonArray ?: return emptyList()
        return entries.mapNotNull { elem ->
            val obj = elem as? JsonObject ?: return@mapNotNull null
            val path = obj["path"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
            val kind = obj["kind"]?.jsonPrimitive?.contentOrNull ?: "file"
            ProjectFileEntry(path = path, kind = kind)
        }
    }

    suspend fun readProjectFile(envId: String, cwd: String, relativePath: String): String {
        val payload = buildJsonObject {
            put("cwd", cwd)
            put("relativePath", relativePath)
        }
        val result = callRpc(envId, T3RpcMethods.PROJECTS_READ_FILE, payload)
        return (result as? JsonObject)?.get("contents")?.jsonPrimitive?.contentOrNull ?: ""
    }

    suspend fun fetchWorkspaceCatalog(
        envId: String,
        instanceId: String?,
        cwd: String?,
        forceRefresh: Boolean = false,
    ): WorkspaceCatalog {
        val normalizedCwd = cwd?.trim().orEmpty()
        val normalizedInstanceId = instanceId?.trim().orEmpty()
        val cacheKey = "$envId|$normalizedInstanceId|$normalizedCwd"
        val now = System.currentTimeMillis()
        if (!forceRefresh) {
            val cached = workspaceCatalogCache[cacheKey]
            if (cached != null && !cached.catalog.slashCommandsPending && now - cached.fetchedAtMs < 5 * 60_000L) {
                return cached.catalog
            }
        }
        val payload = buildJsonObject {
            if (normalizedInstanceId.isNotEmpty()) put("instanceId", normalizedInstanceId)
            if (normalizedCwd.isNotEmpty()) put("cwd", normalizedCwd)
            put("workspaceSnapshotsOnDemand", true)
        }
        val result = callRpc(envId, T3RpcMethods.SERVER_REFRESH_PROVIDERS, payload)
        val obj = result as? JsonObject ?: return WorkspaceCatalog()
        val catalog = T3ProtocolParser.parseWorkspaceCatalogFromRefresh(
            resultObj = obj,
            instanceId = normalizedInstanceId.ifEmpty { null },
            cwd = normalizedCwd.ifEmpty { null },
        )
        workspaceCatalogCache[cacheKey] = CachedWorkspaceCatalog(catalog, now)
        return catalog
    }

    suspend fun browseFilesystem(
        envId: String,
        partialPath: String,
        cwd: String? = null,
    ): FilesystemBrowseResult {
        val payload = buildJsonObject {
            put("partialPath", partialPath.trim())
            if (!cwd.isNullOrBlank()) put("cwd", cwd.trim())
        }
        val result = callRpc(envId, T3RpcMethods.FILESYSTEM_BROWSE, payload)
        val obj = result as? JsonObject ?: return FilesystemBrowseResult("", emptyList())
        return T3ProtocolParser.parseFilesystemBrowseResult(obj)
    }

    suspend fun createProject(
        envId: String,
        title: String,
        workspaceRoot: String,
        createWorkspaceRootIfMissing: Boolean = false,
    ): ProjectEntity {
        val cleanRoot = workspaceRoot.trim().let { raw ->
            if (raw.length > 1) raw.trimEnd('/', '\\') else raw
        }
        val cleanTitle = title.trim().ifEmpty {
            cleanRoot.substringAfterLast('/').substringAfterLast('\\').ifBlank { cleanRoot }
        }
        val projectId = T3Commands.newProjectId()
        val payload = T3Commands.createProject(
            projectId = projectId,
            title = cleanTitle,
            workspaceRoot = cleanRoot,
            createWorkspaceRootIfMissing = createWorkspaceRootIfMissing,
        )
        val result = callRpc(envId, T3RpcMethods.PROJECTS_MUTATE, payload)
        val parsed = (result as? JsonObject)?.let { T3ProtocolParser.parseProject(it) }
        val entity = ProjectEntity(
            environmentId = envId,
            projectId = parsed?.projectId ?: projectId,
            title = parsed?.title ?: cleanTitle,
            workspaceRoot = parsed?.workspaceRoot ?: cleanRoot,
            defaultModelInstanceId = parsed?.defaultModelInstanceId,
            defaultModel = parsed?.defaultModel,
            pinnedAt = parsed?.pinnedAt,
            archivedAt = parsed?.archivedAt,
            updatedAt = parsed?.updatedAt?.takeIf { it > 0L } ?: System.currentTimeMillis(),
        )
        db.projects().upsert(entity)
        return entity
    }

    suspend fun fetchPullRequestInfo(envId: String, prUrl: String, cwd: String?): PullRequestInfo {
        val refPayload = buildJsonObject {
            put("url", prUrl)
            if (!cwd.isNullOrBlank()) put("cwd", cwd)
        }
        val detail = runCatching {
            callRpc(envId, T3RpcMethods.PULL_REQUESTS_DETAIL, refPayload) as? JsonObject
        }.getOrNull()
        val checksObj = runCatching {
            callRpc(envId, T3RpcMethods.PULL_REQUESTS_CHECKS, refPayload) as? JsonObject
        }.getOrNull()

        val title = detail?.get("title")?.jsonPrimitive?.contentOrNull ?: prUrl
        val state = detail?.get("state")?.jsonPrimitive?.contentOrNull ?: "open"
        val headRef = detail?.get("headRefName")?.jsonPrimitive?.contentOrNull
            ?: detail?.get("headBranch")?.jsonPrimitive?.contentOrNull
        val baseRef = detail?.get("baseRefName")?.jsonPrimitive?.contentOrNull
            ?: detail?.get("baseBranch")?.jsonPrimitive?.contentOrNull

        val checksArr = (checksObj?.get("checks") as? JsonArray)
            ?: (checksObj?.get("items") as? JsonArray)
            ?: (detail?.get("checks") as? JsonArray)
            ?: JsonArray(emptyList())

        val checks = checksArr.mapNotNull { elem ->
            val obj = elem as? JsonObject ?: return@mapNotNull null
            val name = obj["name"]?.jsonPrimitive?.contentOrNull
                ?: obj["context"]?.jsonPrimitive?.contentOrNull
                ?: return@mapNotNull null
            val status = obj["conclusion"]?.jsonPrimitive?.contentOrNull
                ?: obj["state"]?.jsonPrimitive?.contentOrNull
                ?: obj["status"]?.jsonPrimitive?.contentOrNull
                ?: "pending"
            PullRequestCheckItem(name = name, status = status)
        }

        return PullRequestInfo(
            title = title,
            state = state,
            headRef = headRef,
            baseRef = baseRef,
            checks = checks,
        )
    }

    suspend fun searchClusterMirror(
        query: String,
        limit: Int = 15,
    ): List<ClusterMirrorSearchHit> = withContext(Dispatchers.IO) {
        val trimmed = query.trim()
        if (trimmed.length < 2) return@withContext emptyList()
        val envLabels = db.environments().getEnabled().associate { env ->
            env.id.removePrefix("t3link:") to env.label
        }

        val baseUrl = _t3LinkBaseUrl.value
        if (baseUrl != null) {
            val encodedQ = URLEncoder.encode(trimmed, "UTF-8")
            val request = Request.Builder()
                .url("${baseUrl.trimEnd('/')}/_cluster/mirror/search?q=$encodedQ&limit=$limit")
                .get()
                .header("Accept", "application/json")
                .build()
            val direct = runCatching {
                httpClient.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) return@use emptyList<ClusterMirrorSearchHit>()
                    val body = response.body?.string().orEmpty()
                    parseClusterMirrorHits(body, envLabels)
                }
            }.getOrNull()
            if (direct != null) return@withContext direct
        }

        val connectedEnvId = sessions.entries.firstOrNull { it.value.isConnected() }?.key
            ?: return@withContext emptyList()
        runCatching {
            val payload = buildJsonObject {
                put("query", trimmed)
                put("limit", limit)
            }
            val result = callRpc(connectedEnvId, T3RpcMethods.CLUSTER_MIRROR_SEARCH, payload)
            parseClusterMirrorHits(result.toString(), envLabels)
        }.getOrDefault(emptyList())
    }

    private fun parseClusterMirrorHits(
        rawJson: String,
        envLabels: Map<String, String>,
    ): List<ClusterMirrorSearchHit> {
        val root = runCatching {
            T3AuthClient.DefaultJson.parseToJsonElement(rawJson).jsonObject
        }.getOrNull() ?: return emptyList()
        val hits = root["hits"] as? JsonArray ?: return emptyList()
        return hits.mapNotNull { elem ->
            val obj = elem as? JsonObject ?: return@mapNotNull null
            val nodeId = obj["nodeId"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val threadId = obj["threadId"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            if (nodeId.isEmpty() || threadId.isEmpty()) return@mapNotNull null
            val nodeLabel = obj["nodeLabel"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                ?: envLabels[nodeId]
                ?: nodeId
            ClusterMirrorSearchHit(
                nodeId = nodeId,
                nodeLabel = nodeLabel,
                threadId = threadId,
                title = obj["title"]?.jsonPrimitive?.contentOrNull?.ifBlank { "Untitled thread" }
                    ?: "Untitled thread",
                snippet = obj["snippet"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                updatedUnixMs = obj["updatedUnixMs"]?.jsonPrimitive?.longOrNull ?: 0L,
            )
        }
    }

    suspend fun resumeThreadFromMirror(
        targetEnvId: String,
        sourceEnvId: String,
        sourceThreadId: String,
        projectId: String? = null,
    ): MirrorResumeResult {
        val sourceIdentifier = sourceEnvId.removePrefix("t3link:")
        val payload = buildJsonObject {
            put("sourceEnvironmentId", sourceIdentifier)
            put("sourceThreadId", sourceThreadId)
            if (!projectId.isNullOrBlank()) {
                put("projectId", projectId)
            }
        }
        val result = callRpc(targetEnvId, T3RpcMethods.THREAD_HANDOFF_RESUME_FROM_MIRROR, payload)
        val obj = result as? JsonObject
            ?: throw IllegalStateException("Server returned an unexpected resume response")
        val threadId = obj["threadId"]?.jsonPrimitive?.contentOrNull
            ?: throw IllegalStateException("Server did not return a resumed threadId")
        val resolvedProjectId = obj["projectId"]?.jsonPrimitive?.contentOrNull.orEmpty()
        val created = obj["created"]?.jsonPrimitive?.booleanOrNull ?: true
        val branch = obj["branch"]?.jsonPrimitive?.contentOrNull
        val bundleApplied = obj["bundleApplied"]?.jsonPrimitive?.booleanOrNull ?: false
        wakeAll()
        return MirrorResumeResult(
            threadId = threadId,
            projectId = resolvedProjectId,
            created = created,
            branch = branch,
            bundleApplied = bundleApplied,
        )
    }

    private suspend fun dispatchCommand(envId: String, command: JsonObject): JsonElement =
        callRpc(envId, T3RpcMethods.DISPATCH_COMMAND, command)

    private suspend fun callRpc(envId: String, tag: String, payload: JsonElement): JsonElement {
        val session = sessions[envId] ?: throw IllegalStateException("Server is not connected")
        return session.callRpc(tag, payload)
    }
}
