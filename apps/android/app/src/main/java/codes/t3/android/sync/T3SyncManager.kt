package codes.t3.android.sync

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import androidx.room.withTransaction
import codes.t3.android.data.EnvironmentEntity
import codes.t3.android.data.OutboxEntity
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.ProjectEntity
import codes.t3.android.data.QueuedAnswer
import codes.t3.android.data.SidebarInfo
import codes.t3.android.data.T3Database
import codes.t3.android.data.T3Preferences
import codes.t3.android.data.ThreadItemEntity
import codes.t3.android.protocol.AudioPrompt
import codes.t3.android.protocol.FilesystemBrowseResult
import codes.t3.android.protocol.InboxLine
import codes.t3.android.protocol.ProviderOptionSelection
import codes.t3.android.protocol.SnoozePresetSetting
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3Commands
import codes.t3.android.protocol.T3LinkNative
import codes.t3.android.protocol.T3LinkStatus
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.protocol.T3RpcMethods
import codes.t3.android.protocol.ThreadLaunchAttempt
import codes.t3.android.protocol.ThreadLaunchDraft
import codes.t3.android.protocol.ThreadRuntime
import codes.t3.android.protocol.ThreadSteering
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
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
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
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.net.URLEncoder
import okhttp3.OkHttpClient
import okhttp3.Request

data class MirrorResumeResult(
    val threadId: String,
    val projectId: String,
    val created: Boolean,
    val branch: String?,
    val bundleApplied: Boolean,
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
    private val _activeEnvironmentIds = MutableStateFlow(emptySet<String>())
    val activeEnvironmentIds = _activeEnvironmentIds.asStateFlow()
    internal val mirrorRoutes = combine(activeEnvironmentIds, preferences.serverEnvironmentIds, ::MirrorRoutes)

    private data class CachedWorkspaceCatalog(
        val catalog: WorkspaceCatalog,
        val fetchedAtMs: Long,
    )

    private val workspaceCatalogCache = ConcurrentHashMap<String, CachedWorkspaceCatalog>()

    @Volatile
    private var focusedThread: Pair<String?, String?> = null to null

    private val _currentLists = MutableStateFlow(emptySet<String>())
    val currentLists = _currentLists.asStateFlow()
    private val _connectedServers = MutableStateFlow(emptySet<String>())
    internal val connectedServers = _connectedServers.asStateFlow()

    private val _snoozePresets = MutableStateFlow(emptyMap<String, List<SnoozePresetSetting>>())
    internal val snoozePresets = _snoozePresets.asStateFlow()

    private val _currentThread = MutableStateFlow<SyncedThread?>(null)
    internal val currentThread = _currentThread.asStateFlow()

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

    @Synchronized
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
            // After a process death there are no live attempts. Make retries
            // stoppable even if a session cannot connect or is disabled.
            db.outbox().recoverInterrupted(envId = null)
            combine(
                db.environments().observeEnabledIds().distinctUntilChanged(),
                preferences.flow.map { it.t3LinkConfigJson.isNotBlank() }.distinctUntilChanged(),
            ) { ids, meshEnabled ->
                ids to activeEnvironmentIds(ids, meshEnabled)
            }.collect { (ids, active) ->
                _activeEnvironmentIds.value = active
                reconcileSessions(active)
                if (active.size < ids.size) db.environments().markOffline(ids - active)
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
        runCatching {
            // Cellular may already be available and validated when Wi-Fi disappears.
            cm.registerDefaultNetworkCallback(
                object : ConnectivityManager.NetworkCallback() {
                    private var current: Network? = null
                    private var validated: Boolean? = null
                    private var transports: List<Int>? = null

                    override fun onAvailable(network: Network) {
                        val changed = current != null
                        current = network
                        validated = null
                        transports = null
                        rebind(changed)
                    }

                    private fun rebind(changed: Boolean) {
                        // Migrate the embedded QUIC socket in place across Wi-Fi <-> cellular handoffs
                        // and refresh tsnet DNS. Keep `t3link:` loopback sockets open instead of bouncing them.
                        T3LinkNative.rebindNetwork()
                        refreshT3LinkStatus()
                        tsnet.updateSystemDns()
                        for ((id, session) in sessions) {
                            if (changed && !id.startsWith("t3link:")) {
                                session.triggerReconnectNow()
                            } else {
                                session.networkChanged()
                            }
                        }
                    }

                    override fun onLinkPropertiesChanged(
                        network: Network,
                        linkProperties: LinkProperties,
                    ) {
                        tsnet.updateSystemDns()
                    }

                    override fun onLost(network: Network) {
                        if (current == network) sessions.values.forEach { it.networkLost() }
                    }

                    override fun onCapabilitiesChanged(
                        network: Network,
                        caps: NetworkCapabilities,
                    ) {
                        if (current != network) return
                        val wasValidated = validated
                        validated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                        // A VPN can keep its Network while switching the underlying transport.
                        val previous = transports
                        transports = listOf(
                            NetworkCapabilities.TRANSPORT_WIFI,
                            NetworkCapabilities.TRANSPORT_CELLULAR,
                            NetworkCapabilities.TRANSPORT_ETHERNET,
                        ).filter(caps::hasTransport)
                        if (previous != null && previous != transports) {
                            rebind(changed = true)
                        } else if (wasValidated == false && validated == true) {
                            rebind(changed = false)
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
                    focusedThreadProvider = { focusedThread },
                    onConnectionCountChanged = { updateConnectionSummary() },
                    onServerEnvironmentId = { preferences.setServerEnvironmentId(id, it) },
                    onSnoozePresets = { presets -> _snoozePresets.update { it + (id to presets) } },
                    resolveBaseUrl = { raw -> T3LinkNative.resolveBaseUrl(raw, _t3LinkBaseUrl.value) },
                ).also { session ->
                    val (environment, thread) = focusedThread
                    if (environment == id) session.setFocusedThread(thread)
                    session.start()
                }
            }
        }
        updateConnectionSummary()
    }

    @Synchronized
    private fun updateConnectionSummary() {
        val total = sessions.size
        val connected = sessions.filterValues { it.isConnected() }.keys
        _connectedServers.value = connected
        _connectionSummary.value = connected.size to total
        _currentLists.value = sessions.filterValues { it.hasCurrentList() }.keys
        _currentThread.value = focusedThread.first?.let { envId ->
            sessions[envId]?.currentThread()
        }
    }

    fun wakeAll() {
        sessions.values.forEach { it.wakeNow() }
    }

    /** Return the IDs of servers that could not confirm their list. */
    suspend fun refresh(includeArchived: Boolean = false, skipCurrent: Boolean = false): List<String> = coroutineScope {
        sessionsReady.await()
        activeEnvironmentIds.value.map { id ->
            async {
                val session = sessions[id] ?: return@async id
                if (skipCurrent && !includeArchived && session.hasLiveList()) return@async null
                if (session.refresh(includeArchived)) null else id
            }
        }.awaitAll().filterNotNull().filter { it in activeEnvironmentIds.value }
    }

    suspend fun loadOlder(envId: String, threadId: String, cursor: String) {
        val session = sessions[envId] ?: error("Server is not connected")
        session.loadOlder(threadId, cursor)
    }

    fun reloadThread(envId: String, threadId: String) {
        sessions[envId]?.reloadThread(threadId)
        updateConnectionSummary()
    }

    internal fun isFocused(envId: String, threadId: String) = focusedThread == envId to threadId

    fun clearFocusedThread(envId: String, threadId: String) {
        if (focusedThread == envId to threadId) setFocusedThread(null, null)
    }

    fun setFocusedThread(envId: String?, threadId: String?) {
        focusedThread = envId to threadId
        for ((id, session) in sessions) {
            session.setFocusedThread(if (id == envId) threadId else null)
        }
        updateConnectionSummary()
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
        preferences.setServerEnvironmentId(envId, null)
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
        messageId: String = T3Commands.newMessageId(),
        insteadOfAnswering: String? = null,
    ) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        val entry = OutboxEntity(
            commandId = T3Commands.newCommandId(),
            environmentId = envId,
            threadId = threadId,
            messageId = messageId,
            text = trimmed,
            dispatchMode = dispatchMode,
            targetRunId = targetRunId,
            modelSelectionJson = modelSelectionJson,
            status = "pending",
            insteadOfAnswering = insteadOfAnswering,
        )
        db.withTransaction {
            check(envId in activeEnvironmentIds.value && db.environments().getById(envId)?.enabled == true) {
                "This server is unavailable. Check Servers & Settings."
            }
            if (dispatchMode == "steer_active") {
                val current = db.threads().getById(envId, threadId)
                check(targetRunId != null && current != null &&
                    targetRunId == ThreadRuntime(current.status, current.activeRunId).steerTargetRunId
                ) { "The running turn changed. Check the thread before sending again." }
            }
            db.outbox().upsert(entry)
        }
        sessions[envId]?.notifyOutboxChanged()
    }

    suspend fun retryOutboxMessage(entry: OutboxEntity, asFollowUp: Boolean) {
        val envId = entry.environmentId
        db.withTransaction {
            check(envId in activeEnvironmentIds.value && db.environments().getById(envId)?.enabled == true) {
                "This server is unavailable. Check Servers & Settings."
            }
            val thread = checkNotNull(db.threads().getById(envId, entry.threadId)) {
                "This thread is unavailable. Refresh the thread before trying again."
            }
            val runningRunId = ThreadRuntime(thread.status, thread.activeRunId).steerTargetRunId
            db.outbox().deleteConfirmed(envId)
            if (db.outbox().discard(entry.commandId, entry.status) == 1) {
                db.outbox().upsert(entry.retry(runningRunId, asFollowUp))
            }
        }
        sessions[envId]?.notifyOutboxChanged()
    }

    suspend fun cancelOutboxMessage(entry: OutboxEntity) {
        val dao = db.outbox()
        val removed = if (entry.status == "confirming" || entry.status == "queued") {
            dao.stopRetrying(entry.commandId, entry.status)
        } else {
            dao.discard(entry.commandId, entry.status)
        }
        check(removed == 1) {
            "The message may already be on its way."
        }
        sessions[entry.environmentId]?.notifyOutboxChanged()
    }

    suspend fun stopRun(envId: String, threadId: String, runId: String) {
        // A replayed thread-wide stop could interrupt a later run on another device.
        dispatchCommand(envId, T3Commands.runInterrupt(threadId, runId))
    }

    suspend fun updateQueuedRun(envId: String, threadId: String, runId: String, start: Boolean) {
        dispatchCommand(envId, T3Commands.queuedRun(threadId, runId, start))
    }

    internal suspend fun commandOutput(item: ThreadItemEntity) = item.readCommandOutput { tag, payload ->
        callRpc(item.environmentId, tag, payload)
    }

    private suspend fun threadFamily(envId: String, threadId: String): List<JsonObject> {
        val result = callRpc(envId, T3RpcMethods.GET_THREAD_FAMILY, buildJsonObject {
            put("threadId", threadId)
        }).jsonObject
        check(!result.isFallback())
        return result.getValue("threads").jsonArray.map { it.jsonObject }
    }

    internal suspend fun canDiscussSuggestion(envId: String, threadId: String): Boolean =
        threadFamily(envId, threadId).any { T3ProtocolParser.canDiscussSuggestion(it, threadId) }

    internal suspend fun childThreads(envId: String, threadId: String): Map<String, String> {
        return threadFamily(envId, threadId).mapNotNull { T3ProtocolParser.parseThreadShell(it) }
            .filter { it.archivedAt == null && it.deletedAt == null && it.sidebar.parentThreadId == threadId }
            .associate { it.threadId to it.title }
    }

    internal suspend fun readUserCard(envId: String, threadId: String, id: String) =
        sessions[envId]?.readUserCard(threadId, id)

    suspend fun respondApproval(
        envId: String,
        threadId: String,
        requestId: String,
        decision: String,
        feedback: String? = null,
    ) {
        val receipt = dispatchCommand(envId, T3Commands.respondApproval(threadId, requestId, decision, feedback))
        closeRequest(envId, threadId, requestId, "completed", receipt)
    }

    suspend fun respondUserInput(request: PendingRequestEntity, answers: JsonObject) {
        val envId = request.environmentId
        val threadId = request.threadId
        val questions = T3ProtocolParser.parseQuestionsFromPayload(request.payloadJson)
        val messageMode = T3ProtocolParser.isMessageQuestion(request.payloadJson)
        db.withTransaction {
            check(envId in activeEnvironmentIds.value && db.environments().getById(envId)?.enabled == true) {
                "This server is unavailable. Check Servers & Settings."
            }
            val current = db.pendingRequests().getById(envId, threadId, request.requestId)
            check(current?.kind == "user_input" && current.status == "pending" && questions.isNotEmpty() &&
                T3ProtocolParser.isMessageQuestion(current.payloadJson) == messageMode &&
                T3ProtocolParser.parseQuestionsFromPayload(current.payloadJson) == questions
            ) { "The question changed. Review it before answering." }
            check(db.outbox().getAnswers(envId, threadId).none { it.answer?.requestId == request.requestId }) {
                "This question already has an answer waiting."
            }
            val text = questions.mapNotNull { question ->
                val value = answers[question.id] ?: return@mapNotNull null
                val values = if (value is JsonArray) value else listOf(value)
                values.joinToString { option ->
                    val raw = option.jsonPrimitive.content
                    question.options.firstOrNull { it.value == raw }?.label ?: raw
                }
            }.joinToString("\n")
            db.outbox().upsert(OutboxEntity(
                commandId = T3Commands.newCommandId(),
                environmentId = envId,
                threadId = threadId,
                messageId = T3Commands.newMessageId(),
                text = text,
                dispatchMode = "answer",
                targetRunId = null,
                modelSelectionJson = null,
                answer = QueuedAnswer(request.requestId, current.observedSequence, questions, answers, messageMode),
            ))
        }
        sessions[envId]?.notifyOutboxChanged()
    }

    suspend fun dismissUserInput(envId: String, threadId: String, requestId: String) {
        val receipt = dispatchCommand(envId, T3Commands.dismissUserInput(threadId, requestId))
        closeRequest(envId, threadId, requestId, "cancelled", receipt)
    }

    // The command can be acknowledged before the thread stream catches up.
    private suspend fun closeRequest(envId: String, threadId: String, requestId: String, status: String, sequence: Long) {
        db.confirmRequest(envId, threadId, requestId, status, sequence)
        sessions[envId]?.clearResolvedAlert(threadId, requestId)
            ?: notifier.cancelPendingRequest(envId, threadId, requestId)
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

    internal suspend fun undoSettle(
        envId: String,
        threadId: String,
        pinned: Boolean,
        before: SidebarInfo,
        snoozeToRestore: () -> Long?,
    ) {
        dispatchCommand(envId, T3Commands.undoSettleThread(threadId, before.unsettledAt))
        if (pinned) {
            dispatchCommand(envId, T3Commands.pinThread(threadId, true, before.pinOrderKey))
        } else if (before.activeOrderKey != null) {
            dispatchCommand(envId, T3Commands.reorderActiveThread(threadId, before.activeOrderKey))
        }
        // Pinning clears the snooze, so check for a wake and restore it last.
        if (before.snoozedUntil != null) snoozeToRestore()?.let { setSnooze(envId, threadId, it) }
    }

    /** Wakes the thread when [until] is null. */
    suspend fun setSnooze(envId: String, threadId: String, until: Long?) {
        dispatchCommand(envId, T3Commands.snoozeThread(threadId, until))
    }

    internal suspend fun setLineDismissed(envId: String, threadId: String, line: InboxLine, dismissed: Boolean) {
        dispatchCommand(envId, T3Commands.setLineDismissed(threadId, line, dismissed))
    }

    internal suspend fun dismissSuggestion(envId: String, threadId: String, suggestionId: String) {
        dispatchCommand(envId, T3Commands.dismissSuggestion(threadId, suggestionId))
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

    internal fun workspace(envId: String) = WorkspaceQueries { method, payload ->
        callRpc(envId, method, payload)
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

    suspend fun searchClusterMirror(
        query: String,
        limit: Int = 15,
    ): List<ClusterMirrorSearchHit> = withContext(Dispatchers.IO) {
        val trimmed = query.trim()
        if (trimmed.length < 2) return@withContext emptyList()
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
                    parseClusterMirrorHits(T3AuthClient.DefaultJson.parseToJsonElement(body))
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
            parseClusterMirrorHits(result)
        }.getOrDefault(emptyList())
    }

    private fun parseClusterMirrorHits(root: JsonElement): List<ClusterMirrorSearchHit> {
        val hits = (root as? JsonObject)?.get("hits") as? JsonArray ?: return emptyList()
        return hits.mapNotNull { (it as? JsonObject)?.let(::parseClusterMirrorHit) }
    }

    suspend fun resumeThreadFromMirror(
        targetEnvId: String,
        sourceIdentifier: String,
        sourceThreadId: String,
        projectId: String? = null,
    ): MirrorResumeResult {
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

    private suspend fun dispatchCommand(envId: String, command: JsonObject): Long {
        val response = command["type"]?.jsonPrimitive?.content in setOf("runtime-request.respond", "thread.user-input.dismiss")
        val session = sessions[envId] ?: throw IllegalStateException("Server is not connected")
        val result = session.callRpc(T3RpcMethods.DISPATCH_COMMAND, command, liveOnly = response)
        if ((result as? JsonObject)?.get("queued")?.jsonPrimitive?.booleanOrNull == true) {
            throw CommandQueuedOffline()
        }
        check(
            result.confirmsCommand(command.getValue("commandId").jsonPrimitive.content) &&
                (!response || result.isLiveReceipt())
        ) {
            "The server did not confirm the command."
        }
        return result.jsonObject.getValue("sequence").jsonPrimitive.long
    }

    private suspend fun callRpc(envId: String, tag: String, payload: JsonElement): JsonElement {
        val session = sessions[envId] ?: throw IllegalStateException("Server is not connected")
        return session.callRpc(tag, payload)
    }
}

internal data class SyncedThread(val environmentId: String, val threadId: String, val steering: ThreadSteering?)

internal class CommandQueuedOffline : IllegalStateException(
    "Queued offline. Check the conversation when the server reconnects before trying again.",
)
