package codes.t3.android.sync

import android.os.SystemClock
import android.util.Log
import androidx.room.withTransaction
import codes.t3.android.data.EnvironmentEntity
import codes.t3.android.data.ProjectEntity
import codes.t3.android.data.T3Database
import codes.t3.android.data.ThreadEntity
import codes.t3.android.data.ThreadItemEntity
import codes.t3.android.data.isQueuedPrompt
import codes.t3.android.protocol.AudioModel
import codes.t3.android.protocol.AudioPrompt
import codes.t3.android.protocol.EffectRpcSocket
import codes.t3.android.protocol.ParsedRun
import codes.t3.android.protocol.ParsedThreadProjection
import codes.t3.android.protocol.ParsedThreadShell
import codes.t3.android.protocol.ParsedTurnItem
import codes.t3.android.protocol.ProviderOption
import codes.t3.android.protocol.RpcFailureException
import codes.t3.android.protocol.SnoozePresetSetting
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3AuthException
import codes.t3.android.protocol.T3LinkNative
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.protocol.T3RpcMethods
import codes.t3.android.protocol.ThreadRuntime
import codes.t3.android.protocol.ThreadSteering
import codes.t3.android.protocol.audioModels
import codes.t3.android.protocol.parseSnoozePresets
import codes.t3.android.protocol.uploadRecording
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient

internal fun ParsedTurnItem.toEntity(envId: String, threadId: String) = ThreadItemEntity(
    environmentId = envId,
    threadId = threadId,
    itemId = itemId,
    ordinal = ordinal,
    type = type,
    role = role,
    title = title,
    text = text,
    detailJson = detailJson,
    recordingTranscripts = recordingTranscripts,
    streaming = streaming,
    status = status,
    createdAt = createdAt,
    updatedAt = updatedAt,
)

internal inline fun ParsedRun.reconcilePrompt(
    envId: String,
    threadId: String,
    existing: ThreadItemEntity?,
    nextOrdinal: () -> Int = { queuePosition },
): ThreadItemEntity? {
    val messageId = userMessageId ?: return existing
    if (status == "queued") {
        // Reserve the message key before message.updated. Empty slots are never shown as prompts.
        return existing?.copy(status = promptStatus, ordinal = queuePosition, detailJson = id)
            ?: ThreadItemEntity(
                envId, threadId, "msg:$messageId", queuePosition, "user_message", "user",
                null, "", id, false, promptStatus, 0, 0,
            )
    }
    if (existing == null || (existing.detailJson != null && existing.detailJson != id)) return existing
    if (cancelledBeforeStart && (existing.status == null || existing.isQueuedPrompt)) return null
    if (!existing.isQueuedPrompt) return existing
    if (existing.text.isEmpty() && existing.title == null) return null
    return existing.copy(status = null, ordinal = nextOrdinal())
}

/**
 * Maintains one multiplexed WebSocket session to a single T3 Code server:
 *  - Server config stream (providers & models)
 *  - Shell stream (projects & thread metadata, with incremental `afterSequence` resume)
 *  - Rex-inspired prioritized batch thread catch-up (`orchestration.syncThreads` with
 *    automatic fallback to sequential `subscribeThread` on older servers)
 *  - Live tail stream for the currently focused thread
 *  - Automatic outbox delivery
 */
internal class EnvironmentSyncSession(
    private val envId: String,
    private val db: T3Database,
    private val httpClientForEnv: (EnvironmentEntity) -> OkHttpClient,
    private val authClient: T3AuthClient,
    private val notifier: T3Notifier,
    private val isNotificationsEnabled: suspend () -> Boolean,
    private val focusedThreadProvider: () -> Pair<String?, String?>,
    private val onConnectionCountChanged: () -> Unit,
    private val onServerEnvironmentId: suspend (String) -> Unit,
    private val onSnoozePresets: (List<SnoozePresetSetting>) -> Unit,
    private val resolveBaseUrl: (String) -> String? = { it },
) {
    private val json: Json = T3AuthClient.DefaultJson
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    private var shellReady = false

    @Volatile
    private var destinationOffline = false

    private val shellRefresh = ShellRefresh { activeSocket?.checkAfterStall() }
    private val wakeChannel = Channel<Unit>(Channel.CONFLATED)
    private val outboxTrigger = Channel<Unit>(Channel.CONFLATED)
    private val batchSyncTrigger = Channel<Unit>(Channel.CONFLATED)
    private class Focus(val id: String, var reload: Boolean = false) {
        @Volatile var ready = false
    }
    private val focus = MutableStateFlow<Focus?>(null)
    private val steering = android.util.LruCache<String, ThreadSteering>(64)

    private val notifiedRequests = ConcurrentHashMap.newKeySet<Pair<String, String>>()
    // Keep a suppressed live request ID until the worker can verify it. A general
    // refresh may be coalesced with the check but cannot erase that evidence.
    private val badgeChecks = MutableStateFlow<Map<String?, String?>>(emptyMap())

    @Volatile
    private var activeSocket: EffectRpcSocket? = null

    @Volatile
    private var liveAudioModels = emptySet<AudioModel>()

    @Volatile
    private var mainLoopJob: Job? = null

    fun start() {
        if (mainLoopJob?.isActive == true) return
        mainLoopJob = scope.launch { runLoop() }
    }

    fun stop() {
        shellRefresh.fail()
        mainLoopJob?.cancel()
        activeSocket?.close("Session stopped")
        activeSocket = null
        scope.cancel()
    }

    fun wakeNow() {
        wakeChannel.trySend(Unit)
        // If already connected, trigger an immediate batch catch-up and outbox flush.
        if (activeSocket != null) {
            batchSyncTrigger.trySend(Unit)
            outboxTrigger.trySend(Unit)
        }
    }

    suspend fun refresh(includeArchived: Boolean): Boolean =
        shellRefresh.request(includeArchived) {
            if (activeSocket == null) wakeChannel.trySend(Unit)
            outboxTrigger.trySend(Unit)
        }

    fun triggerReconnectNow() {
        activeSocket?.close("Network changed")
        wakeChannel.trySend(Unit)
    }

    fun setFocusedThread(threadId: String?) {
        val previous = focus.getAndUpdate { if (it?.id == threadId) it else threadId?.let { id -> Focus(id) } }
        if (previous != null && previous.id != threadId) refreshBadges(previous.id)
    }

    fun reloadThread(threadId: String) {
        refreshBadges(threadId)
        focus.update { if (it?.id == threadId) Focus(threadId, reload = true) else it }
        wakeNow()
    }

    fun networkChanged() {
        focus.update { it?.let { current -> Focus(current.id, current.reload) } }
        shellReady = false
        shellRefresh.reopen()
        onConnectionCountChanged()
        wakeNow()
    }

    fun networkLost() {
        activeSocket?.let(::markOffline)
    }

    private fun markOffline(socket: EffectRpcSocket) {
        if (socket !== activeSocket || destinationOffline) return
        destinationOffline = true
        focus.update { if (it?.ready == true) Focus(it.id, it.reload) else it }
        if (shellReady) {
            shellReady = false
            shellRefresh.reopen()
        }
        onConnectionCountChanged()
    }

    private suspend fun probeDestination(socket: EffectRpcSocket, downloading: Boolean = false) {
        val before = socket.framePartsReceived
        try {
            socket.call("server.probe", timeoutMs = 5_000)
        } catch (error: Exception) {
            currentCoroutineContext().ensureActive()
            if (error is java.net.SocketTimeoutException && socket.framePartsReceived != before) {
                if (downloading) return
                throw error
            }
            markOffline(socket)
            throw error
        }
    }

    private fun EffectRpcSocket.threadStream(payload: JsonObject) =
        subscribe(T3RpcMethods.SUBSCRIBE_THREAD, payload).watchThreadSync({ framePartsReceived }) {
            probeDestination(this, downloading = true)
        }

    private fun refreshBadges(threadId: String? = null, suppressedId: String? = null) {
        badgeChecks.update { it + (threadId to (suppressedId ?: it[threadId])) }
    }

    internal fun takeBadgeChecks() = badgeChecks.getAndUpdate { emptyMap() }

    fun notifyOutboxChanged() {
        outboxTrigger.trySend(Unit)
    }

    suspend fun callRpc(tag: String, payload: JsonElement, liveOnly: Boolean = false): JsonElement {
        val sock = activeSocket ?: throw IllegalStateException("Server is currently offline")
        return sock.call(tag, payload, liveOnly = liveOnly)
    }

    internal suspend fun readUserCard(threadId: String, id: String): LiveUserCard? {
        val socket = activeSocket ?: return null
        // The list names the local card even when it falls outside the bounded timeline.
        val result = socket.call(T3RpcMethods.GET_TURN_ITEM, buildJsonObject {
            put("threadId", threadId)
            put("itemId", id)
        }) as? JsonObject ?: return null
        val card = parseUserCard(result, threadId, id) ?: run {
            refreshBadges(threadId)
            return null
        }
        return LiveUserCard(card) { tag, answer ->
            check(activeSocket === socket && shellReady)
            val row = db.threads().getById(envId, threadId)
            check(row?.pendingRequestId == id && row.pendingRequestKind == "user_only")
            try {
                socket.call(tag, answer)
            } finally {
                refreshBadges(threadId)
            }
        }
    }

    internal suspend fun submitAudio(
        prompt: AudioPrompt,
        destination: String,
        method: String,
        command: (JsonObject) -> JsonObject,
    ): JsonObject {
        val socket = activeSocket ?: error("Server is currently offline")
        fun checkModel() {
            check(socket === activeSocket && prompt.model in liveAudioModels) {
                "The connected server must confirm audio support for this model"
            }
        }
        checkModel()
        val file = prompt.stage(envId, destination) {
            val env = requireNotNull(db.environments().getById(envId))
            val base = resolveBaseUrl(env.baseUrl) ?: error("Waiting for the server connection")
            val ticket = socket.call(T3RpcMethods.CREATE_UPLOAD_URL, prompt.metadata).jsonObject
            uploadRecording(httpClientForEnv(env), base, ticket, prompt.clip)
        }
        fun deletePending() {
            scope.launch {
                runCatching {
                    callRpc(T3RpcMethods.DELETE_ATTACHMENT, buildJsonObject {
                        put("attachmentId", file.getValue("id"))
                    })
                }
            }
        }
        prompt.onDiscard = ::deletePending
        checkModel()
        val payload = command(file)
        // A lost reply or a t3-link offline receipt may leave delivery pending.
        // Only delete on discard if the server explicitly rejected the command.
        prompt.onDiscard = null
        val result = try {
            socket.call(method, payload).jsonObject
        } catch (err: RpcFailureException) {
            prompt.commandFailed(err, ::deletePending)
            throw err
        }
        if (result["queued"]?.jsonPrimitive?.booleanOrNull != true) deletePending()
        return result
    }

    fun isConnected(): Boolean = activeSocket != null && !destinationOffline

    fun hasCurrentList(): Boolean = isConnected() && shellReady

    internal fun currentThread(): SyncedThread? = focus.value?.takeIf { it.ready && isConnected() }?.let {
        SyncedThread(envId, it.id, steering.get(it.id))
    }

    private fun updateSteering(threadId: String, policy: ThreadSteering?) {
        val prior = if (policy == null) steering.remove(threadId) else steering.put(threadId, policy)
        if (prior != policy && focus.value?.id == threadId) onConnectionCountChanged()
    }

    fun hasLiveList(): Boolean = hasCurrentList() && activeSocket?.hasRecentTraffic() == true

    private suspend fun runLoop() {
        // Android can keep posted notifications after this process has been replaced.
        notifiedRequests.addAll(notifier.activeRequests(envId))
        var backoffMs = 500L
        while (true) {
            val env = db.environments().getById(envId)
            if (env == null || !env.enabled) {
                db.environments().updateConnectionState(envId, "offline", null)
                onConnectionCountChanged()
                return
            }

            try {
                val resolvedBaseUrl = resolveBaseUrl(env.baseUrl)
                if (resolvedBaseUrl == null) {
                    db.environments().updateConnectionState(
                        id = envId,
                        state = "connecting",
                        error = "Waiting for t3-link mesh tunnel…",
                    )
                    onConnectionCountChanged()
                    waitBackoffOrWake(backoffMs)
                    backoffMs = (backoffMs * 2).coerceAtMost(4_000L)
                    continue
                }

                db.environments().updateConnectionState(
                    id = envId,
                    state = if (backoffMs == 500L) "connecting" else "reconnecting",
                    error = null,
                )
                onConnectionCountChanged()

                val tailnetId = if (T3LinkNative.isVirtualUrl(env.baseUrl)) null else env.tailnetId
                val wsTicket = authClient.mintWebSocketTicket(resolvedBaseUrl, env.accessToken, tailnetId)
                val wsUrl = T3AuthClient.buildWebSocketUrl(resolvedBaseUrl, wsTicket)
                val socket = EffectRpcSocket(
                    httpClient = httpClientForEnv(env),
                    wsUrl = wsUrl,
                    scope = scope,
                    json = json,
                )
                socket.connect()
                shellReady = false
                destinationOffline = false
                focus.value?.ready = false
                liveAudioModels = emptySet()
                activeSocket = socket
                backoffMs = 500L

                db.environments().updateConnectionState(
                    id = envId,
                    state = "connected",
                    error = null,
                    connectedAt = System.currentTimeMillis(),
                )
                onConnectionCountChanged()

                // Run all multiplexed streams in parallel until socket closes.
                coroutineScope {
                    val configJob = launch { runConfigStream(socket) }
                    val shellJob = launch { runShellStream(socket) }
                    val focusedJob = launch { runFocusedThreadLoop(socket) }
                    val batchJob = launch { runBackgroundBatchSyncLoop(socket) }
                    val badgeJob = launch { runBadgeChecks(socket) }
                    val outboxJob = launch { runOutboxLoop(socket) }

                    // Flush outbox immediately on open.
                    outboxTrigger.trySend(Unit)

                    val closeError = socket.awaitClosed()
                    configJob.cancel()
                    shellJob.cancel()
                    focusedJob.cancel()
                    batchJob.cancel()
                    badgeJob.cancel()
                    outboxJob.cancel()

                    if (closeError != null) throw closeError
                    shellRefresh.fail()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: T3AuthException) {
                shellRefresh.fail()
                activeSocket?.close("Auth error")
                activeSocket = null
                val isAsleep = e.statusCode == 503 && e.message?.contains("asleep", ignoreCase = true) == true
                val state = when {
                    e.isAuthInvalid -> "auth_error"
                    isAsleep -> "asleep"
                    else -> "reconnecting"
                }
                db.environments().updateConnectionState(
                    envId,
                    state,
                    if (isAsleep) null else e.message,
                )
                onConnectionCountChanged()
                if (e.isAuthInvalid) {
                    // Wait until user re-pairs or triggers wake.
                    wakeChannel.receive()
                } else {
                    waitBackoffOrWake(backoffMs)
                    backoffMs = (backoffMs * 2).coerceAtMost(8_000L)
                }
            } catch (e: Throwable) {
                shellRefresh.fail()
                activeSocket?.close("Error")
                activeSocket = null
                db.environments().updateConnectionState(
                    envId,
                    "reconnecting",
                    e.message ?: e::class.simpleName,
                )
                onConnectionCountChanged()
                waitBackoffOrWake(backoffMs)
                backoffMs = (backoffMs * 2).coerceAtMost(8_000L)
            } finally {
                activeSocket = null
                onConnectionCountChanged()
            }
        }
    }

    private suspend fun waitBackoffOrWake(delayMs: Long) {
        withTimeoutOrNull(delayMs) {
            wakeChannel.receive()
        }
    }

    private suspend fun runConfigStream(socket: EffectRpcSocket) {
        val payload = buildJsonObject {
            put("omitKeybindings", true)
            put("workspaceSnapshotsOnDemand", true)
        }
        liveSubscription(onInterrupted = { liveAudioModels = emptySet() }) {
            socket.subscribe(T3RpcMethods.SUBSCRIBE_SERVER_CONFIG, payload)
        }.collect { obj ->
            val type = obj["type"]?.jsonPrimitive?.contentOrNull
            val settings = when (type) {
                "snapshot" -> obj["config"] as? JsonObject
                "settingsUpdated" -> obj["payload"] as? JsonObject
                else -> null
            }?.get("settings") as? JsonObject
            settings?.let(::parseSnoozePresets)?.let(onSnoozePresets)
            val providerContainer = when (type) {
                "snapshot" -> (obj["config"] as? JsonObject)?.also { config ->
                    serverEnvironmentId(config)?.let { onServerEnvironmentId(it) }
                }
                "providerStatuses" -> (obj["payload"] as? JsonObject) ?: obj
                else -> null
            }
            if (providerContainer?.get("providers") is JsonArray) {
                val providers = T3ProtocolParser.parseProvidersFromConfig(providerContainer)
                liveAudioModels = providers.audioModels().toSet()
                val encoded = json.encodeToString(ListSerializer(ProviderOption.serializer()), providers)
                db.environments().updateProvidersJson(envId, encoded)
            }
        }
    }

    private suspend fun runShellStream(socket: EffectRpcSocket) {
        var needsCatchUp = true
        fun markInterrupted() {
            needsCatchUp = true
            shellReady = false
            // The thread stream monitors its own route. Restarting it here
            // would let a healthy thread continually reset the list's backoff.
            if (activeSocket === socket && focus.value?.ready != true) destinationOffline = true
            onConnectionCountChanged()
        }
        shellRefresh.collect(
            subscribe = {
                shellReady = false
                onConnectionCountChanged()
                liveSubscription(onInterrupted = ::markInterrupted) {
                    val env = requireNotNull(db.environments().getById(envId))
                    val payload = buildJsonObject {
                        env.lastShellSequence?.let { put("afterSequence", it) }
                        put("requestCompletionMarker", true)
                        put("omitIdleSubagents", true)
                    }
                    val stream = socket.subscribe(T3RpcMethods.SUBSCRIBE_SHELL, payload)
                    if (T3LinkNative.isVirtualUrl(env.baseUrl)) stream.confirmedLinkShell() else stream
                }
            },
            persist = { item ->
                applyShellItem(item)
                if (item["kind"]?.jsonPrimitive?.content == "snapshot") needsCatchUp = false
            },
            onSynchronized = {
                // A previous connection may have dropped between saving the list and loading details.
                if (needsCatchUp) batchSyncTrigger.trySend(Unit)
                needsCatchUp = false
                destinationOffline = false
                shellReady = true
                refreshBadges()
                outboxTrigger.trySend(Unit)
                onConnectionCountChanged()
            },
            loadArchive = {
                val snapshot = socket.call(T3RpcMethods.GET_ARCHIVED_SHELL_SNAPSHOT, timeoutMs = 10_000L).jsonObject
                check(!snapshot.isCachedSnapshot)
                applyShellSnapshot(snapshot, archiveOnly = true)
                refreshBadges()
            },
        )
    }

    internal suspend fun applyShellItem(obj: JsonObject) {
        val kind = obj.getValue("kind").jsonPrimitive.content
        if (kind != "snapshot" && obj.isCachedSnapshot) return
        if (kind == "snapshot") {
            if (obj.isCachedSnapshot && db.environments().getById(envId)?.lastShellSequence != null) return
            applyShellSnapshot(obj.getValue("snapshot").jsonObject, archiveOnly = false, fromCache = obj.isCachedSnapshot)
            if (!obj.isCachedSnapshot) batchSyncTrigger.trySend(Unit)
            return
        }

        val sequence = requireNotNull(obj.getValue("sequence").jsonPrimitive.longOrNull)
        val change = db.withTransaction {
            var notification: Pair<ThreadEntity?, ThreadEntity>? = null
            when (kind) {
                "project.updated" -> {
                    val project = requireNotNull(T3ProtocolParser.parseProject(obj.getValue("project").jsonObject))
                    db.projects().upsert(project.toEntity(envId))
                }
                "project.removed" -> db.projects().delete(envId, obj.getValue("projectId").jsonPrimitive.content)
                "thread.updated" -> {
                    val parsed = requireNotNull(T3ProtocolParser.parseThreadShell(
                        obj.getValue("thread").jsonObject,
                        forcedArchived = obj["location"]?.jsonPrimitive?.contentOrNull == "archive",
                    ))
                    if (parsed.deletedAt != null) {
                        removeThread(parsed.threadId)
                    } else {
                        val previous = db.threads().getById(envId, parsed.threadId)
                        val incoming = parsed.toEntity(envId, previous?.lastSyncedSequence, previous?.historyCursor)
                        val row = db.withCurrentRequest(incoming, previous, sequence)
                        db.threads().upsert(row)
                        if (row.pendingRequestId != incoming.pendingRequestId) {
                            refreshBadges(row.threadId, incoming.pendingRequestId)
                        } else if (row.hasPendingRequest && (row.archivedAt != null ||
                                row.isSubagent || previous?.pendingRequestId != row.pendingRequestId)
                        ) refreshBadges(row.threadId)
                        // Retaining a local badge until verification is not a new server request.
                        val announced = if (incoming.pendingRequestId == row.pendingRequestId) row
                            else row.withBadge(null, null)
                        notification = previous to announced
                    }
                }
                "thread.removed" -> {
                    // Visiting an archived thread emits an active-list removal for that same ID.
                    val id = obj.getValue("threadId").jsonPrimitive.content
                    val archived = obj["location"]?.jsonPrimitive?.contentOrNull == "archive"
                    val cached = db.threads().getById(envId, id)
                    // The active stream also emits removals when archived conversations change.
                    if (cached?.hasPendingRequest == true || db.pendingRequests().openRequests(envId, id).isNotEmpty()) {
                        refreshBadges(id)
                    } else if (cached != null && (cached.archivedAt != null) == archived) {
                        db.removeThreadData(envId, id)
                    }
                    if (notifiedRequests.any { it.first == id }) refreshBadges(id)
                }
                else -> error("Unsupported thread list update")
            }
            db.environments().updateShellSequence(envId, sequence)
            notification
        }
        if (change != null) {
            val (previous, next) = change
            maybeNotifyShellChange(previous, next)
            if (next.threadId != focus.value?.id && next.archivedAt == null) {
                batchSyncTrigger.trySend(Unit)
            }
        }
    }

    private suspend fun removeThread(threadId: String) {
        updateSteering(threadId, null)
        db.removeThreadData(envId, threadId)
        clearDeletedThreadAlerts(threadId)
    }

    internal suspend fun applyShellSnapshot(snapshot: JsonObject, archiveOnly: Boolean, fromCache: Boolean = snapshot.isCachedSnapshot) {
        val sequence = requireNotNull(snapshot.getValue("snapshotSequence").jsonPrimitive.longOrNull)
        val projects = snapshot.getValue("projects").jsonArray.map {
            requireNotNull(T3ProtocolParser.parseProject(it.jsonObject)).toEntity(envId)
        }
        fun parseThreads(items: JsonArray, archived: Boolean) = items.map {
            requireNotNull(T3ProtocolParser.parseThreadShell(it.jsonObject, forcedArchived = archived))
        }.filter { it.deletedAt == null }

        val threads = parseThreads(snapshot.getValue("threads").jsonArray, archiveOnly) +
            parseThreads(snapshot["archivedThreads"]?.jsonArray ?: JsonArray(emptyList()), true)
        val received = threads.mapTo(HashSet()) { it.threadId }
        db.withTransaction {
            val cached = db.threads().getShellCursors(envId).associateBy { it.threadId }
            val badged = db.threads().getBadgedThreadIds(envId).toSet()
            db.projects().applyShellProjects(envId, projects, archiveOnly, cached = fromCache)
            db.threads().upsertAll(threads.mapNotNull {
                val previous = cached[it.threadId]
                if (fromCache && previous != null) return@mapNotNull null
                val old = if (previous?.hasPendingRequest == true) db.threads().getById(envId, it.threadId) else null
                val row = db.withCurrentRequest(
                    it.toEntity(envId, previous?.lastSyncedSequence, previous?.historyCursor), old,
                    liveSequence = sequence.takeUnless { fromCache },
                    hasDetail = it.threadId in badged,
                )
                if (!fromCache && it.pendingRequestId != null && row.pendingRequestId != it.pendingRequestId) {
                    refreshBadges(it.threadId, it.pendingRequestId)
                }
                row
            })
            if (fromCache) return@withTransaction
            // Active snapshots omit idle subagents. The archive has an independent snapshot
            // and cannot advance the live replay cursor.
            val obsolete = cached.values.filter {
                (it.archivedAt != null) == archiveOnly && (archiveOnly || !it.isSubagent) &&
                    it.threadId !in received && it.threadId !in badged
            }
            obsolete.chunked(900).forEach { rows ->
                db.threads().removeShellRows(envId, rows.map { it.threadId })
            }
            if (!archiveOnly) db.environments().updateShellSequence(envId, sequence)
        }
        if (!fromCache && notifiedRequests.isNotEmpty()) {
            for (row in threads) {
                val id = row.pendingRequestId ?: continue
                if (row.sidebar.finishedDelegateCard(row.pendingRequestKind) && (row.threadId to id) in notifiedRequests) {
                    clearResolvedAlert(row.threadId, id)
                }
            }
        }
    }

    private fun clearDeletedThreadAlerts(threadId: String) {
        notifiedRequests.filter { it.first == threadId }.forEach { clearResolvedAlert(threadId, it.second) }
    }

    internal fun clearResolvedAlert(threadId: String, requestId: String) {
        notifiedRequests.remove(threadId to requestId)
        notifier.cancelPendingRequest(envId, threadId, requestId)
    }

    private suspend fun maybeNotifyShellChange(previous: ThreadEntity?, next: ThreadEntity) {
        if (previous?.sidebar?.hasGuestRequest == true && next.sidebar.hasGuestRequest != true) {
            notifier.cancelThreadUpdate(envId, next.threadId)
        }
        if (next.sidebar.finishedDelegateCard(next.pendingRequestKind) || next.archivedAt != null ||
            next.pendingRequestKind == "auth_refresh" ||
            next.isSubagent && next.sidebar.childRunLive == false && next.sidebar.sideChat != true ||
            next.pendingRequestKind == "user_input" && next.sidebar.sideChat != true &&
                (next.isSubagent || next.sidebar.parentEnvironmentId != null)
        ) {
            next.pendingRequestId?.let { clearResolvedAlert(next.threadId, it) }
            return
        }
        if (!isNotificationsEnabled()) return
        val (focusedEnv, focusedThread) = focusedThreadProvider()
        val isOnScreen = focusedEnv == envId && focusedThread == next.threadId
        if (isOnScreen) return

        // The shell can carry a request before the full conversation arrives.
        if (next.hasPendingRequest && next.pendingRequestId != null) {
            if (notifiedRequests.add(next.threadId to next.pendingRequestId)) {
                notifier.notifyPendingRequest(
                    envId = envId,
                    threadId = next.threadId,
                    requestId = next.pendingRequestId,
                    threadTitle = next.title,
                    kind = next.pendingRequestKind ?: "approval",
                    contextLabel = db.threadContext(envId, next.projectId),
                )
                if (db.pendingRequests().getById(envId, next.threadId, next.pendingRequestId)?.isTerminal == true) {
                    clearResolvedAlert(next.threadId, next.pendingRequestId)
                }
            }
            return
        }

        if (next.sidebar.hasGuestRequest == true && previous != null && previous.sidebar.hasGuestRequest != true &&
            next.sidebar.parentEnvironmentId == null && !next.isSubagent
        ) {
            notifier.notifyThreadUpdate(envId, next.threadId, next.title, "Guest request", db.threadContext(envId, next.projectId))
        }
    }

    private suspend fun runBadgeChecks(socket: EffectRpcSocket) {
        while (true) {
            badgeChecks.first { it.isNotEmpty() }
            val checks = takeBadgeChecks()
            val ids = checks.keys.filterNotNullTo(mutableSetOf())
            // The deduplication set also remembers alerts the user swiped away.
            val posted = if (notifiedRequests.isEmpty()) emptySet() else notifier.activeRequests(envId)
            if (null in checks) {
                ids += db.threads().getBadgedThreadIds(envId)
                posted.mapTo(ids) { it.first }
            }
            for (id in ids) {
                try {
                    val closed = withTimeoutOrNull(10_000L) {
                        db.refreshRequestBadge(
                            envId, id,
                            reload = { socket.questionSnapshot(id) },
                            loadFamily = {
                                socket.call(T3RpcMethods.GET_THREAD_FAMILY, buildJsonObject { put("threadId", id) })
                                    .jsonObject
                            },
                            loadArchive = { socket.call(T3RpcMethods.GET_ARCHIVED_SHELL_SNAPSHOT).jsonObject },
                            onDeleted = { clearDeletedThreadAlerts(id) },
                            alerted = posted.filter { it.first == id }.mapTo(mutableSetOf()) { it.second },
                            suppressedId = checks[id],
                            onConfirmed = { maybeNotifyShellChange(null, it) },
                        )
                    }
                    closed?.forEach { clearResolvedAlert(id, it) }
                } catch (_: Exception) {
                    // A missing RPC on an older server must leave the request actionable.
                    currentCoroutineContext().ensureActive()
                }
            }
        }
    }

    /**
     * Leave the focused thread to its live subscription. A second writer could overwrite
     * an answer or a newly loaded history page with an older snapshot.
     */
    private suspend fun runBackgroundBatchSyncLoop(socket: EffectRpcSocket) {
        for (ignored in batchSyncTrigger) {
            // Brief coalesce window so bursts of shell updates batch cleanly.
            delay(120L)
            while (batchSyncTrigger.tryReceive().isSuccess) {
                // drain coalesced signals
            }
            val env = db.environments().getById(envId) ?: continue
            val cursors = db.threads().getTopCursorsForSync(envId, limit = 20)
                .filterNot { it.threadId == focus.value?.id }
                .map { it.threadId to it.lastSyncedSequence }
            if (cursors.isEmpty()) continue

            if (env.supportsBatchSync) {
                val success = runCatching {
                    runServerBatchSync(socket, cursors)
                    true
                }.getOrElse { err ->
                    if (err is RpcFailureException && err.message?.contains("syncThreads", ignoreCase = true) == true) {
                        db.environments().updateSupportsBatchSync(envId, false)
                        false
                    } else if (err is CancellationException) {
                        throw err
                    } else {
                        false
                    }
                }
                if (!success) {
                    runFallbackSequentialCatchUp(socket, cursors)
                }
            } else {
                runFallbackSequentialCatchUp(socket, cursors)
            }
        }
    }

    // Ask for full detail to verify legacy answers. Keep the saved cursor for
    // distinguishing a server restore from a late snapshot on every sync path.
    private suspend fun runServerBatchSync(
        socket: EffectRpcSocket,
        cursors: List<Pair<String, Long?>>,
    ) {
        val recheck = db.pendingRequests().unverifiedThreads(envId, cursors.map { it.first })
        val payload = buildJsonObject {
            put("acceptBoundedSnapshot", true)
            put(
                "threads",
                buildJsonArray {
                    for ((tid, seq) in cursors) {
                        add(
                            buildJsonObject {
                                put("threadId", tid)
                                if (seq != null && tid !in recheck) put("afterSequence", seq)
                            },
                        )
                    }
                },
            )
        }
        socket.subscribe(T3RpcMethods.SYNC_THREADS, payload).collect { elem ->
            val obj = elem as? JsonObject ?: return@collect
            if (obj.isCachedSnapshot && obj["kind"]?.jsonPrimitive?.contentOrNull != "thread.snapshot") return@collect
            val focusedId = focus.value?.id
            if (focusedId != null && obj["threadId"]?.jsonPrimitive?.contentOrNull == focusedId) return@collect
            when (obj["kind"]?.jsonPrimitive?.contentOrNull) {
                "thread.up-to-date" -> {
                    val tid = obj["threadId"]?.jsonPrimitive?.contentOrNull ?: return@collect
                    val seq = obj["sequence"]?.jsonPrimitive?.longOrNull ?: return@collect
                    if (cursors.none { it.first == tid && it.second == seq }) {
                        db.threads().advanceSyncedSequence(envId, tid, seq)
                    }
                }
                "thread.snapshot" -> {
                    val tid = obj["threadId"]?.jsonPrimitive?.contentOrNull ?: return@collect
                    val seq = obj["snapshotSequence"]?.jsonPrimitive?.longOrNull ?: return@collect
                    val proj = obj["projection"] as? JsonObject ?: return@collect
                    val projection = requireNotNull(T3ProtocolParser.parseThreadProjection(proj, seq))
                    check(projection.threadId == tid)
                    persistThreadProjection(projection, obj, cursors.firstOrNull { it.first == tid }?.second)
                }
                "thread.event" -> {
                    val tid = obj["threadId"]?.jsonPrimitive?.contentOrNull ?: return@collect
                    val seq = obj["sequence"]?.jsonPrimitive?.longOrNull ?: return@collect
                    val ev = obj["event"] as? JsonObject ?: return@collect
                    applyThreadDomainEvent(tid, seq, ev)
                }
                "thread.missing" -> {
                    val tid = obj["threadId"]?.jsonPrimitive?.contentOrNull ?: return@collect
                    val cursor = cursors.firstOrNull { it.first == tid } ?: return@collect
                    db.withTransaction {
                        val row = db.threads().getById(envId, tid) ?: return@withTransaction
                        if (row.hasPendingRequest || db.pendingRequests().openRequests(envId, tid).isNotEmpty()) {
                            refreshBadges(tid)
                        } else if (row.lastSyncedSequence == cursor.second) {
                            db.removeThreadData(envId, tid)
                            if (notifiedRequests.any { it.first == tid }) refreshBadges(tid)
                        }
                    }
                }
                "batch.complete" -> Unit
            }
        }
    }

    /**
     * Backwards-compatible fallback for older servers (e.g. `0.1.12`) without `orchestration.syncThreads`:
     * pipelines one-shot `subscribeThread(requestCompletionMarker=true)` for the top recent threads,
     * stopping each stream the instant `"synchronized"` arrives.
     */
    private suspend fun runFallbackSequentialCatchUp(
        socket: EffectRpcSocket,
        cursors: List<Pair<String, Long?>>,
    ) {
        val recheck = db.pendingRequests().unverifiedThreads(envId, cursors.map { it.first })
        for ((tid, afterSeq) in cursors.take(12)) {
            // Skip focused thread since `runFocusedThreadLoop` already holds a live subscription for it.
            if (tid == focus.value?.id) continue
            runCatching {
                val payload = buildJsonObject {
                    put("threadId", tid)
                    if (afterSeq != null && tid !in recheck) put("afterSequence", afterSeq)
                    put("requestCompletionMarker", true)
                    put("acceptBoundedSnapshot", true)
                }
                withTimeoutOrNull(8_000L) {
                    socket.subscribe(T3RpcMethods.SUBSCRIBE_THREAD, payload).collect { elem ->
                        val obj = elem as? JsonObject ?: return@collect
                        if (tid == focus.value?.id) throw CatchUpDoneSignal()
                        val done = handleThreadStreamItem(tid, obj, afterSeq)
                        if (done || obj.isCachedSnapshot) {
                            throw CatchUpDoneSignal()
                        }
                    }
                }
            }.onFailure { err ->
                if (err is CancellationException && err !is CatchUpDoneSignal) throw err
            }
        }
    }

    private class CatchUpDoneSignal : CancellationException("caught up")

    /**
     * Holds a live streaming subscription for whichever thread is currently open on screen,
     * cancelling and switching instantaneously when the user navigates to another thread.
     */
    private suspend fun runFocusedThreadLoop(socket: EffectRpcSocket) {
        focus.collectLatest { target ->
            val threadId = target?.id ?: return@collectLatest
            var waitingSince = SystemClock.elapsedRealtime()
            fun setReady(ready: Boolean) {
                if (target.ready == ready) return
                target.ready = ready
                if (ready) {
                    val elapsed = SystemClock.elapsedRealtime() - waitingSince
                    if (elapsed >= 5_000) Log.i("T3Sync", "Conversation caught up after $elapsed ms")
                    outboxTrigger.trySend(Unit)
                } else {
                    waitingSince = SystemClock.elapsedRealtime()
                }
                onConnectionCountChanged()
            }
            // Loopback pongs only confirm the phone's local proxy. Only the focused
            // subscription can tell us that this particular conversation caught up.
            setReady(false)
            var cursorAtSubscribe: Long? = null
            liveSubscription(maxBackoffMs = 8_000L, onInterrupted = { setReady(false) }) {
                val thread = db.threads().getById(envId, threadId)
                cursorAtSubscribe = thread?.lastSyncedSequence
                val recheck = db.pendingRequests().unverifiedThreads(envId, listOf(threadId)).isNotEmpty()
                val payload = buildJsonObject {
                    put("threadId", threadId)
                    val needPolicy = thread?.activeRunId != null && steering.get(threadId) == null
                    if (!target.reload && !recheck && !needPolicy && thread?.historyCursor != null &&
                        thread.lastSyncedSequence != null
                    ) {
                        put("afterSequence", thread.lastSyncedSequence)
                    }
                    put("requestCompletionMarker", true)
                    put("acceptBoundedSnapshot", true)
                }
                socket.threadStream(payload)
            }.collect { obj ->
                if (handleThreadStreamItem(threadId, obj, cursorAtSubscribe)) {
                    if (destinationOffline && focus.value === target) {
                        destinationOffline = false
                        shellRefresh.reopen()
                    }
                    setReady(true)
                }
                if (!obj.isCachedSnapshot && obj["kind"]?.jsonPrimitive?.contentOrNull == "snapshot") {
                    target.reload = false
                }
            }
        }
    }

    suspend fun loadOlder(threadId: String, cursor: String) = withContext(Dispatchers.IO) {
        val env = requireNotNull(db.environments().getById(envId))
        val base = resolveBaseUrl(env.baseUrl) ?: error("Waiting for the server connection")
        val tailnet = if (T3LinkNative.isVirtualUrl(env.baseUrl)) null else env.tailnetId
        val page = authClient.threadHistory(base, env.accessToken, tailnet, threadId, cursor)
        val items = T3ProtocolParser.parseHistoryPage(page).map { it.toEntity(envId, threadId) }
        val next = if (page.getValue("hasMoreHistory").jsonPrimitive.boolean) {
            requireNotNull(page.getValue("nextCursor").jsonPrimitive.contentOrNull)
                .also { require(it.isNotBlank() && it != cursor) }
        } else ""
        db.withTransaction {
            // A newer snapshot can replace the window while this request is in flight.
            if (db.threads().getById(envId, threadId)?.historyCursor != cursor) return@withTransaction
            val offset = db.threadItems().getMinOrdinal(envId, threadId).coerceAtMost(0)
            db.threadItems().insertHistory(items.map {
                if (it.ordinal < 0) it.copy(ordinal = offset + it.ordinal) else it
            })
            db.threads().updateHistoryCursor(envId, threadId, next)
        }
    }

    internal suspend fun handleThreadStreamItem(
        threadId: String, obj: JsonObject, cursorAtSubscribe: Long? = null,
    ): Boolean {
        if (obj.isCachedSnapshot && obj["kind"]?.jsonPrimitive?.contentOrNull != "snapshot") return false
        return when (obj["kind"]?.jsonPrimitive?.contentOrNull) {
            "snapshot" -> {
                val seq = obj["snapshotSequence"]?.jsonPrimitive?.longOrNull ?: return false
                val proj = obj["projection"] as? JsonObject ?: return false
                T3ProtocolParser.parseThreadProjection(proj, seq)?.let {
                    check(it.threadId == threadId)
                    persistThreadProjection(it, obj, cursorAtSubscribe)
                }
                false
            }
            "event" -> {
                val seq = obj["sequence"]?.jsonPrimitive?.longOrNull ?: return false
                val ev = obj["event"] as? JsonObject ?: return false
                applyThreadDomainEvent(threadId, seq, ev)
                false
            }
            "unknown-event" -> {
                obj["sequence"]?.jsonPrimitive?.longOrNull?.let {
                    db.threads().advanceSyncedSequence(envId, threadId, it)
                }
                false
            }
            "synchronized" -> true
            else -> false
        }
    }

    private suspend fun persistThreadProjection(
        projection: ParsedThreadProjection, snapshot: JsonObject, cursorAtSubscribe: Long?,
    ) {
        val cursor = snapshot["historyCursor"]?.jsonPrimitive?.contentOrNull.orEmpty()
        val itemEntities = projection.items.map { it.toEntity(envId, projection.threadId) }
        val sequence = projection.snapshotSequence
        val reqEntities = projection.requests.map { it.toEntity(envId, projection.threadId, sequence) }
        val closed = mutableSetOf<String>()
        var verify = false
        db.withTransaction {
            val tid = projection.threadId
            val thread = db.threads().getById(envId, tid)
            // The server replaces an ahead-of-server cursor after a restore. Reject an
            // older batch only if local events advanced while the request was in flight.
            val replacingFutureCursor = thread?.lastSyncedSequence?.let { it > projection.snapshotSequence } == true
            if (replacingFutureCursor && thread?.lastSyncedSequence != cursorAtSubscribe) return@withTransaction
            if (!snapshot.canApplyThreadSnapshot(thread?.lastSyncedSequence, thread?.historyCursor)) return@withTransaction
            if (thread == null && (snapshot.isCachedSnapshot || focus.value?.id == tid)) {
                // A mirror hit may be archived or outside the active shell window.
                val source = snapshot["projection"]?.jsonObject?.get("thread") as? JsonObject ?: return@withTransaction
                val shell = T3ProtocolParser.parseThreadShell(source) ?: return@withTransaction
                if (shell.deletedAt != null || shell.threadId != tid) return@withTransaction
                db.threads().upsert(shell.toEntity(envId, null, null))
            }
            if (snapshot.isCachedSnapshot) {
                // A migration or a pruned shell row can leave detail rows without a cursor.
                if (db.threadItems().getMaxOrdinal(envId, tid) >= 0 || db.threadItems().getMinOrdinal(envId, tid) < 0) {
                    return@withTransaction
                }
                db.threadItems().insertHistory(itemEntities)
                for (request in reqEntities) {
                    if (request.status == "pending" && db.pendingRequests().getById(envId, tid, request.requestId) == null) {
                        db.mergeRequest(request)
                    }
                }
                if (reqEntities.isNotEmpty()) db.reconcileRequestBadge(envId, tid)
                db.threads().updateHistoryCursor(envId, tid, cursor)
                db.threads().updateSyncedSequence(envId, tid, projection.snapshotSequence)
                return@withTransaction
            }
            val source = snapshot.getValue("projection").jsonObject
            val pending = db.pendingRequests()
            val complete = snapshot.isBoundedSnapshot() &&
                projection.requests.completeRequests(source["runtimeRequests"] as? JsonArray)
            if (replacingFutureCursor) {
                if (!complete) return@withTransaction
                pending.deleteByThread(envId, tid)
            }
            val open = pending.openRequests(envId, tid)
            val ids = reqEntities.mapTo(mutableSetOf()) { it.requestId }
            val closedItems = mutableMapOf<String, ThreadItemEntity>()
            val results = if (complete) source.userCardResults().map { it.toEntity(envId, tid, sequence) } else emptyList()
            for (incoming in reqEntities + results) {
                if (incoming.status != "pending" && (!complete || !incoming.isTerminal)) continue
                val result = db.mergeRequest(incoming)
                if (incoming.status == "pending" && result.status != "pending") verify = true
                if (!result.isTerminal) continue
                if (incoming.isTerminal) {
                    if (thread?.pendingRequestId == result.requestId || open.any { it.requestId == result.requestId } ||
                        (tid to result.requestId) in notifiedRequests
                    ) closed += result.requestId
                } else {
                    // A snapshot started before an answer may still contain the original waiting turn.
                    T3ProtocolParser.requestItemId(result.payloadJson)?.let { id ->
                        db.threadItems().getById(envId, tid, id)?.let { closedItems[id] = it }
                    }
                }
            }
            if (complete) {
                for (request in open) {
                    if (request.requestId in ids) continue
                    if (request.status == "unverified" && thread?.pendingRequestId != request.requestId) {
                        db.mergeRequest(request.copy(status = "absent", observedSequence = sequence))
                    } else verify = true
                }
                if (thread?.hasPendingRequest == true && thread.pendingRequestId !in ids) verify = true
            }
            val items = if (closedItems.isEmpty()) itemEntities else itemEntities.map { closedItems[it.itemId] ?: it }
            db.threadItems().replaceThreadItems(envId, tid, items)
            if (db.outbox().hasEntries(envId, tid)) acknowledgeOutbox(tid, snapshot.outboxMessageIds())
            updateSteering(tid, ThreadSteering.fromProjection(source, projection.activeRunId))
            if (thread?.hasPendingRequest == true || reqEntities.isNotEmpty() || open.isNotEmpty()) {
                db.reconcileRequestBadge(envId, tid)
            }
            pending.trimClosed(envId, tid)
            db.threads().updateHistoryCursor(envId, projection.threadId, cursor)
            db.threads().updateSyncedSequence(envId, projection.threadId, projection.snapshotSequence)
            db.threads().updateRuntimeMeta(
                envId = envId,
                threadId = projection.threadId,
                status = projection.status,
                activeRunId = projection.activeRunId,
                title = projection.title,
            )
        }
        closed.forEach { clearResolvedAlert(projection.threadId, it) }
        if (verify) refreshBadges(projection.threadId)
    }

    // Keep the request read and write together with its turn so a concurrent answer
    // cannot be overwritten by an older pending event.
    private suspend fun applyThreadDomainEvent(threadId: String, sequence: Long, event: JsonObject) {
        if (sequence <= 0 || event.isFallback()) return
        val type = event["type"]?.jsonPrimitive?.contentOrNull
        val payload = event["payload"] as? JsonObject
        if (payload?.isFallback() == true) return
        val isTurn = type == "turn-item.updated" &&
            payload?.get("type")?.jsonPrimitive?.contentOrNull in setOf("approval_request", "user_input_request")
        val requestUpdate = when {
            payload == null -> null
            isTurn -> T3ProtocolParser.parseRuntimeRequest(payload, linkedItem = payload)
            type == "runtime-request.updated" -> T3ProtocolParser.parseRuntimeRequest(payload)
            type == "turn-item.updated" -> payload.userCardResult()
            else -> null
        }
        var closed: String? = null
        db.withTransaction {
            // A late form may belong to a different request than the last event. Apply
            // it against its own record, without moving the thread cursor backwards.
            val late = db.threads().advanceSyncedSequence(envId, threadId, sequence) == 0 &&
                db.threads().getById(envId, threadId) != null
            if (requestUpdate != null) {
                val request = requestUpdate.toEntity(envId, threadId, sequence)
                if (request.status != "pending" && !request.isTerminal) return@withTransaction
                val merged = db.mergeRequest(request)
                db.reconcileRequestBadge(envId, threadId)
                if (request.isTerminal && merged.isTerminal) closed = merged.requestId
                if (late && merged.status == "pending") refreshBadges(threadId)
                if (request.status == "pending" && merged.status != "pending") {
                    refreshBadges(threadId)
                    return@withTransaction
                }
            }
            if (late) return@withTransaction
            when (type) {
                "turn-item.updated" -> {
                    if (payload != null) {
                        val nextOrd = db.threadItems().getMaxOrdinal(envId, threadId) + 1
                        T3ProtocolParser.parseTurnItem(payload, fallbackOrdinal = nextOrd)?.let { parsed ->
                            val row = parsed.toEntity(envId, threadId)
                            if (row.type == "user_message" || row.type == "assistant_message") {
                                db.threadItems().saveMessage(row, turnItemId = payload.getValue("id").jsonPrimitive.content)
                                if (row.type == "user_message") {
                                    acknowledgeOutbox(threadId, listOfNotNull(payload["messageId"]?.jsonPrimitive?.contentOrNull))
                                }
                            } else if ((row.type == "user_input_request" || row.type == "approval_request") &&
                                row.status in setOf("waiting", "pending", "running")
                            ) {
                                val previous = db.threadItems().getById(envId, threadId, row.itemId)
                                if (previous?.status != "completed" && previous?.status != "cancelled") {
                                    db.threadItems().upsert(row)
                                }
                            } else {
                                db.threadItems().upsert(row)
                            }
                        }
                    }
                }
                "message.updated" -> {
                    // Only upsert as fallback if not already represented by a turn item.
                    if (payload != null) {
                        val nextOrd = db.threadItems().getMaxOrdinal(envId, threadId) + 1
                        T3ProtocolParser.parseMessageAsTurnItem(payload, fallbackOrdinal = nextOrd)?.let { parsed ->
                            if (parsed.text.isNotEmpty() || parsed.title != null) {
                                db.threadItems().saveMessage(parsed.toEntity(envId, threadId), turnItemId = null)
                                if (parsed.type == "user_message") {
                                    acknowledgeOutbox(threadId, listOf(payload.getValue("id").jsonPrimitive.content))
                                }
                            }
                        }
                    }
                }
                "provider-session.attached", "provider-session.updated" -> {
                    if (payload != null) {
                        val policy = ThreadSteering.afterUpdate(
                            steering.get(threadId), payload, attached = type == "provider-session.attached",
                        )
                        updateSteering(threadId, policy)
                    }
                }
                "provider-session.detached" -> {
                    val detached = payload?.get("providerSessionId")?.jsonPrimitive?.contentOrNull
                    if (detached != null && detached == steering.get(threadId)?.sessionId) {
                        updateSteering(threadId, null)
                    }
                }
                "run.created", "run.updated" -> {
                    payload?.let { T3ProtocolParser.parseRun(it) }?.let { applyRunUpdate(threadId, it) }
                }
                "thread.deleted" -> {
                    removeThread(threadId)
                    return@withTransaction
                }
            }
        }
        closed?.let { clearResolvedAlert(threadId, it) }
    }

    private suspend fun applyRunUpdate(threadId: String, run: ParsedRun) {
        val items = db.threadItems()
        run.userMessageId?.let { messageId ->
            if (run.cancelledBeforeStart) acknowledgeOutbox(threadId, listOf(messageId))
            val itemId = "msg:$messageId"
            val existing = items.getById(envId, threadId, itemId)
            val updated = run.reconcilePrompt(envId, threadId, existing) {
                items.getMaxOrdinal(envId, threadId) + 1
            }
            if (updated != existing) {
                if (updated == null) items.deleteItem(envId, threadId, itemId) else items.upsert(updated)
            }
        }
        val thread = db.threads().getById(envId, threadId) ?: return
        val current = ThreadRuntime(thread.status, thread.activeRunId)
        val next = current.after(run) { items.hasQueuedMessages(envId, threadId) }
        if (next != current) {
            db.threads().updateRuntimeMeta(envId, threadId, next.status, next.activeRunId, title = null)
        }
    }

    private suspend fun acknowledgeOutbox(threadId: String, messageIds: List<String>) {
        for (ids in messageIds.chunked(900)) {
            if (db.outbox().acknowledge(envId, threadId, ids) > 0) notifyOutboxChanged()
        }
    }

    private suspend fun EffectRpcSocket.questionSnapshot(threadId: String): JsonObject {
        val payload = buildJsonObject {
            put("threadId", threadId)
            put("acceptBoundedSnapshot", true)
            put("requestCompletionMarker", true)
        }
        return threadStream(payload)
            .first {
                val kind = (it as? JsonObject)?.get("kind")?.jsonPrimitive?.contentOrNull
                kind == "snapshot" || kind == "synchronized"
            }
            .jsonObject
    }

    private suspend fun runOutboxLoop(socket: EffectRpcSocket) {
        runTextOutbox(
            envId, db.outbox(), outboxTrigger,
            probe = { probeDestination(socket) },
            checkQuestion = { item ->
                val state = try {
                    checkNotNull(item.answer).checkQuestion(item.threadId, socket.questionSnapshot(item.threadId))
                } catch (error: RpcFailureException) {
                    if (!error.confirmsMissingThread(item.threadId)) throw error
                    QuestionState.Changed
                }
                if (state == QuestionState.Changed) refreshBadges(item.threadId)
                state
            },
            onAccepted = { item, sequence ->
                val answer = item.answer
                if (answer == null) {
                    db.acceptText(item)
                } else {
                    db.withTransaction {
                        db.confirmRequest(envId, item.threadId, answer.requestId, "completed", sequence)
                        db.outbox().deleteSent(item.commandId)
                    }
                    clearResolvedAlert(item.threadId, answer.requestId)
                }
            },
            dispatch = { socket.call(T3RpcMethods.DISPATCH_COMMAND, it, liveOnly = true) },
        )
    }

    private fun codes.t3.android.protocol.ParsedProject.toEntity(envId: String) = ProjectEntity(
        environmentId = envId,
        projectId = projectId,
        title = title,
        workspaceRoot = workspaceRoot,
        defaultModelInstanceId = defaultModelInstanceId,
        defaultModel = defaultModel,
        pinnedAt = pinnedAt,
        archivedAt = archivedAt,
        updatedAt = updatedAt,
    )

    private fun ParsedThreadShell.toEntity(envId: String, existingSyncedSeq: Long?, historyCursor: String?) = ThreadEntity(
        environmentId = envId,
        threadId = threadId,
        projectId = projectId,
        title = title,
        status = status,
        branch = branch,
        worktreePath = worktreePath,
        providerInstanceId = providerInstanceId,
        model = model,
        modelOptionsJson = modelOptionsJson,
        runtimeMode = runtimeMode,
        interactionMode = interactionMode,
        activeRunId = activeRunId,
        latestVisibleMessageText = latestVisibleMessageText,
        latestVisibleMessageRole = latestVisibleMessageRole,
        hasPendingRequest = hasPendingRequest,
        pendingRequestKind = pendingRequestKind,
        pendingRequestId = pendingRequestId,
        hasActionablePlan = hasActionablePlan,
        pinnedAt = pinnedAt,
        archivedAt = archivedAt,
        settledOverride = settledOverride,
        settledAt = settledAt,
        linkedPrUrl = linkedPrUrl,
        linkedPrNumber = linkedPrNumber,
        linkedPrState = linkedPrState,
        isSubagent = isSubagent,
        lastSyncedSequence = existingSyncedSeq,
        historyCursor = historyCursor,
        updatedAt = updatedAt,
        createdAt = createdAt,
        lastVisitedAt = lastVisitedAt,
        sidebar = sidebar,
    )
}
