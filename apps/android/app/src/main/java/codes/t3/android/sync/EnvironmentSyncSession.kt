package codes.t3.android.sync

import androidx.room.withTransaction
import codes.t3.android.data.EnvironmentEntity
import codes.t3.android.data.ProjectEntity
import codes.t3.android.data.ShellCursorRow
import codes.t3.android.data.T3Database
import codes.t3.android.data.ThreadEntity
import codes.t3.android.data.ThreadItemEntity
import codes.t3.android.protocol.AudioModel
import codes.t3.android.protocol.AudioPrompt
import codes.t3.android.protocol.EffectRpcSocket
import codes.t3.android.protocol.ParsedThreadProjection
import codes.t3.android.protocol.ParsedThreadShell
import codes.t3.android.protocol.ParsedTurnItem
import codes.t3.android.protocol.ProviderOption
import codes.t3.android.protocol.RpcFailureException
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3AuthException
import codes.t3.android.protocol.T3Commands
import codes.t3.android.protocol.T3LinkNative
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.protocol.T3RpcMethods
import codes.t3.android.protocol.audioModels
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

/**
 * Maintains one multiplexed WebSocket session to a single T3 Code server:
 *  - Server config stream (providers & models)
 *  - Shell stream (projects & thread metadata, with incremental `afterSequence` resume)
 *  - Rex-inspired prioritized batch thread catch-up (`orchestration.syncThreads` with
 *    automatic fallback to sequential `subscribeThread` on older servers)
 *  - Live tail stream for the currently focused thread
 *  - Automatic outbox delivery
 */
class EnvironmentSyncSession(
    private val envId: String,
    private val db: T3Database,
    private val httpClientForEnv: (EnvironmentEntity) -> OkHttpClient,
    private val authClient: T3AuthClient,
    private val notifier: T3Notifier,
    private val isNotificationsEnabled: suspend () -> Boolean,
    private val focusedThreadProvider: () -> Pair<String?, String?>,
    private val onConnectionCountChanged: () -> Unit,
    private val resolveBaseUrl: (String) -> String? = { it },
) {
    private val json: Json = T3AuthClient.DefaultJson
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    private var shellReady = false

    private val shellRefresh = ShellRefresh { activeSocket?.checkAfterStall() }
    private val wakeChannel = Channel<Unit>(Channel.CONFLATED)
    private val outboxTrigger = Channel<Unit>(Channel.CONFLATED)
    private val batchSyncTrigger = Channel<Unit>(Channel.CONFLATED)
    private val badgeChecks = MutableStateFlow<Set<String?>>(emptySet())
    private class Focus(val id: String, var reload: Boolean = false)
    private val focus = MutableStateFlow<Focus?>(null)

    private val notifiedRequests = ConcurrentHashMap.newKeySet<String>()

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
        if (previous != null && threadId == null) refreshBadges(previous.id)
    }

    fun refreshBadges(threadId: String? = null) {
        // A null ID requests all badged threads on resume or reconnect.
        badgeChecks.update { it + threadId }
    }

    fun reloadThread(threadId: String) {
        refreshBadges(threadId)
        focus.update { if (it?.id == threadId) Focus(threadId, reload = true) else it }
    }

    fun notifyOutboxChanged() {
        outboxTrigger.trySend(Unit)
    }

    suspend fun callRpc(tag: String, payload: JsonElement): JsonElement {
        val sock = activeSocket ?: throw IllegalStateException("Server is currently offline")
        return sock.call(tag, payload)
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

    fun isConnected(): Boolean = activeSocket != null

    fun hasCurrentList(): Boolean = isConnected() && shellReady

    fun hasLiveList(): Boolean = shellReady && activeSocket?.hasRecentTraffic() == true

    private suspend fun runLoop() {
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
        runCatching {
            socket.subscribe(T3RpcMethods.SUBSCRIBE_SERVER_CONFIG, payload).collect { elem ->
                val obj = elem as? JsonObject ?: return@collect
                val type = obj["type"]?.jsonPrimitive?.contentOrNull
                val providerContainer = when (type) {
                    "snapshot" -> obj["config"] as? JsonObject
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
    }

    private suspend fun runShellStream(socket: EffectRpcSocket) {
        var needsCatchUp = true
        shellRefresh.collect(
            subscribe = {
                shellReady = false
                onConnectionCountChanged()
                val cursor = db.environments().getById(envId)?.lastShellSequence
                val payload = buildJsonObject {
                    if (cursor != null) put("afterSequence", cursor)
                    put("requestCompletionMarker", true)
                    put("omitIdleSubagents", true)
                }
                socket.subscribe(T3RpcMethods.SUBSCRIBE_SHELL, payload)
            },
            persist = { item ->
                applyShellItem(item)
                if (item["kind"]?.jsonPrimitive?.content == "snapshot") needsCatchUp = false
            },
            onSynchronized = {
                // A previous connection may have dropped between saving the list and loading details.
                if (needsCatchUp) batchSyncTrigger.trySend(Unit)
                needsCatchUp = false
                refreshBadges()
                shellReady = true
                onConnectionCountChanged()
            },
            loadArchive = {
                val snapshot = socket.call(T3RpcMethods.GET_ARCHIVED_SHELL_SNAPSHOT, timeoutMs = 10_000L)
                applyShellSnapshot(snapshot.jsonObject, archiveOnly = true)
            },
        )
    }

    internal suspend fun applyShellItem(obj: JsonObject) {
        val kind = obj.getValue("kind").jsonPrimitive.content
        if (kind == "snapshot") {
            applyShellSnapshot(obj.getValue("snapshot").jsonObject, archiveOnly = false, fallback = obj.isFallback())
            batchSyncTrigger.trySend(Unit)
            return
        }

        val sequence = requireNotNull(obj.getValue("sequence").jsonPrimitive.longOrNull)
        var deleted: String? = null
        val change = db.withTransaction {
            var notification: Pair<ShellCursorRow?, ParsedThreadShell>? = null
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
                        if (obj.isLiveReceipt()) {
                            db.removeThread(envId, parsed.threadId)
                            deleted = parsed.threadId
                        }
                    } else {
                        val previous = db.threads().getShellCursor(envId, parsed.threadId)
                        db.threads().upsert(parsed.toEntity(envId, previous))
                        notification = previous to parsed
                    }
                }
                "thread.removed" -> {
                    // Visiting an archived thread emits an active-list removal for that same ID.
                    val id = obj.getValue("threadId").jsonPrimitive.content
                    val archived = obj["location"]?.jsonPrimitive?.contentOrNull == "archive"
                    val cached = db.threads().getById(envId, id)
                    if (cached != null && (cached.archivedAt != null) == archived) {
                        if (db.threads().getRequestBadges(envId, id).isEmpty()) db.removeThread(envId, id)
                        else refreshBadges(id)
                    }
                }
                else -> error("Unsupported thread list update")
            }
            db.environments().updateShellSequence(envId, sequence)
            notification
        }
        deleted?.let { notifier.cancelThreadRequests(envId, it) }
        if (change != null) {
            val (previous, next) = change
            maybeNotifyShellChange(previous, next)
            if (previous?.pendingRequestId != next.pendingRequestId ||
                previous?.pendingRequestKind != next.pendingRequestKind ||
                (previous?.hasPendingRequest == true) != next.hasPendingRequest
            ) refreshBadges(next.threadId)
            if (next.threadId != focus.value?.id && next.archivedAt == null) {
                batchSyncTrigger.trySend(Unit)
            }
        }
    }

    internal suspend fun applyShellSnapshot(snapshot: JsonObject, archiveOnly: Boolean, fallback: Boolean = false) {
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
            db.projects().upsertAll(projects)
            // A live empty list still advances the cursor. removeShellRows protects
            // both sources of pending requests, even for an unmarked mirror response.
            if (threads.isEmpty() && (fallback || !snapshot.isLiveReceipt("snapshotSequence"))) return@withTransaction
            val cached = db.threads().getShellCursors(envId).associateBy { it.threadId }
            db.threads().upsertAll(threads.map {
                it.toEntity(envId, cached[it.threadId])
            })
            // Active snapshots omit idle subagents. The archive has an independent snapshot
            // and cannot advance the live replay cursor.
            val obsolete = cached.values.filter {
                (it.archivedAt != null) == archiveOnly && (archiveOnly || !it.isSubagent) && it.threadId !in received
            }
            obsolete.chunked(900).forEach { rows ->
                db.threads().removeShellRows(envId, rows.map { it.threadId })
            }
            if (!archiveOnly) db.environments().updateShellSequence(envId, sequence)
        }
        if (archiveOnly) refreshBadges()
    }

    private suspend fun maybeNotifyShellChange(previous: ShellCursorRow?, next: ParsedThreadShell) {
        if (!isNotificationsEnabled()) return
        val (focusedEnv, focusedThread) = focusedThreadProvider()
        val isOnScreen = focusedEnv == envId && focusedThread == next.threadId
        if (isOnScreen) return

        // 1. New pending approval or user question
        if (next.hasPendingRequest && next.pendingRequestId != null) {
            val key = requestTag(envId, next.threadId, next.pendingRequestId)
            if (notifiedRequests.add(key)) {
                notifier.notifyPendingRequest(
                    envId = envId,
                    threadId = next.threadId,
                    requestId = next.pendingRequestId,
                    threadTitle = next.title,
                    kind = next.pendingRequestKind ?: "approval",
                    prompt = next.latestVisibleMessageText,
                )
            }
            return
        }

        // 2. Agent run transitioned from active -> idle/completed
        val activeStatuses = setOf("running", "starting", "preparing", "waiting", "queued")
        val wasActive = previous != null && previous.status in activeStatuses
        val isNowDone = next.status !in activeStatuses && next.status != "failed"
        if (wasActive && isNowDone) {
            notifier.notifyAgentCompleted(
                envId = envId,
                threadId = next.threadId,
                threadTitle = next.title,
                preview = next.latestVisibleMessageText,
            )
        }
    }

    internal fun takeBadgeChecks() = badgeChecks.getAndUpdate { emptySet() }

    private suspend fun runBadgeChecks(socket: EffectRpcSocket) {
        while (true) {
            badgeChecks.first { it.isNotEmpty() }
            val checks = takeBadgeChecks()
            val ids = if (null in checks) db.threads().getBadgedThreadIds(envId) else checks.filterNotNull()
            for (id in ids) {
                try {
                    val closed = withTimeoutOrNull(10_000L) {
                        db.refreshRequestBadge(
                            envId, id,
                            reload = {
                                socket.subscribe(T3RpcMethods.SUBSCRIBE_THREAD, threadSubscription(id))
                                    .first { (it as? JsonObject)?.get("kind")?.jsonPrimitive?.contentOrNull == "snapshot" }
                                    .jsonObject
                            },
                            loadFamily = {
                                socket.call(T3RpcMethods.GET_THREAD_FAMILY, buildJsonObject { put("threadId", id) })
                                    .jsonObject
                            },
                            loadArchive = { socket.call(T3RpcMethods.GET_ARCHIVED_SHELL_SNAPSHOT).jsonObject },
                            onDeleted = { notifier.cancelThreadRequests(envId, id) },
                        )
                    }
                    closed?.forEach { notifier.cancelPendingRequest(envId, id, it) }
                } catch (_: Exception) {
                    // Older or offline servers may not support both reads. Keep the badge.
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

    private suspend fun runServerBatchSync(
        socket: EffectRpcSocket,
        cursors: List<Pair<String, Long?>>,
    ) {
        val payload = buildJsonObject {
            put("acceptBoundedSnapshot", true)
            put(
                "threads",
                buildJsonArray {
                    for ((tid, seq) in cursors) {
                        add(
                            buildJsonObject {
                                put("threadId", tid)
                                if (seq != null) put("afterSequence", seq)
                            },
                        )
                    }
                },
            )
        }
        socket.subscribe(T3RpcMethods.SYNC_THREADS, payload).collect { elem ->
            val obj = elem as? JsonObject ?: return@collect
            val focusedId = focus.value?.id
            if (focusedId != null && obj["threadId"]?.jsonPrimitive?.contentOrNull == focusedId) return@collect
            when (obj["kind"]?.jsonPrimitive?.contentOrNull) {
                "thread.up-to-date" -> {
                    val tid = obj["threadId"]?.jsonPrimitive?.contentOrNull ?: return@collect
                    val seq = obj["sequence"]?.jsonPrimitive?.longOrNull ?: return@collect
                    if (cursors.none { it.first == tid && it.second == seq }) {
                        db.threads().updateSyncedSequence(envId, tid, seq)
                    }
                }
                "thread.snapshot" -> {
                    val tid = obj["threadId"]?.jsonPrimitive?.contentOrNull ?: return@collect
                    val seq = obj["snapshotSequence"]?.jsonPrimitive?.longOrNull ?: return@collect
                    val proj = obj["projection"] as? JsonObject ?: return@collect
                    val projection = requireNotNull(T3ProtocolParser.parseThreadProjection(proj, seq))
                    check(projection.threadId == tid)
                    persistThreadProjection(projection, obj)
                }
                "thread.event" -> {
                    val tid = obj["threadId"]?.jsonPrimitive?.contentOrNull ?: return@collect
                    applyThreadDomainEvent(tid, obj)
                }
                "thread.missing" -> {
                    val tid = obj["threadId"]?.jsonPrimitive?.contentOrNull ?: return@collect
                    if (!obj.isFallback()) {
                        db.withTransaction { db.removeThread(envId, tid) }
                        notifier.cancelThreadRequests(envId, tid)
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
        for ((tid, afterSeq) in cursors.take(12)) {
            // Skip focused thread since `runFocusedThreadLoop` already holds a live subscription for it.
            if (tid == focus.value?.id) continue
            runCatching {
                val payload = threadSubscription(tid, afterSeq)
                withTimeoutOrNull(8_000L) {
                    socket.subscribe(T3RpcMethods.SUBSCRIBE_THREAD, payload).collect { elem ->
                        val obj = elem as? JsonObject ?: return@collect
                        val done = handleThreadStreamItem(tid, obj)
                        if (done) {
                            throw CatchUpDoneSignal()
                        }
                    }
                }
            }.onFailure { err ->
                if (err is CancellationException && err !is CatchUpDoneSignal) throw err
            }
        }
    }

    private fun threadSubscription(threadId: String, afterSequence: Long? = null) = buildJsonObject {
        put("threadId", threadId)
        if (afterSequence != null) put("afterSequence", afterSequence)
        put("requestCompletionMarker", true)
        put("acceptBoundedSnapshot", true)
    }

    private class CatchUpDoneSignal : CancellationException("caught up")

    /**
     * Holds a live streaming subscription for whichever thread is currently open on screen,
     * cancelling and switching instantaneously when the user navigates to another thread.
     */
    private suspend fun runFocusedThreadLoop(socket: EffectRpcSocket) {
        focus.collectLatest { target ->
            val threadId = target?.id ?: return@collectLatest
            val thread = db.threads().getById(envId, threadId)
            val payload = threadSubscription(
                threadId, thread?.lastSyncedSequence?.takeIf { !target.reload && thread.historyCursor != null },
            )
            try {
                socket.subscribe(T3RpcMethods.SUBSCRIBE_THREAD, payload).collect { elem ->
                    val obj = elem as? JsonObject ?: return@collect
                    handleThreadStreamItem(threadId, obj)
                    if (obj["kind"]?.jsonPrimitive?.contentOrNull == "snapshot") target.reload = false
                }
            } catch (err: CancellationException) {
                throw err
            } catch (_: Exception) {
                // Older servers can reject an individual subscription without closing the socket.
                // Keep listening for a retry or the next focused thread.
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

    internal suspend fun handleThreadStreamItem(threadId: String, obj: JsonObject): Boolean {
        return when (obj["kind"]?.jsonPrimitive?.contentOrNull) {
            "snapshot" -> {
                val seq = obj["snapshotSequence"]?.jsonPrimitive?.longOrNull ?: return false
                val proj = obj["projection"] as? JsonObject ?: return false
                T3ProtocolParser.parseThreadProjection(proj, seq)?.let {
                    if (it.threadId == threadId) persistThreadProjection(it, obj)
                }
                false
            }
            "event" -> {
                applyThreadDomainEvent(threadId, obj)
                false
            }
            "unknown-event" -> {
                obj["sequence"]?.jsonPrimitive?.longOrNull?.let {
                    db.threads().updateSyncedSequence(envId, threadId, it)
                }
                false
            }
            "synchronized" -> true
            else -> false
        }
    }

    private suspend fun persistThreadProjection(projection: ParsedThreadProjection, snapshot: JsonObject) {
        val cursor = snapshot["historyCursor"]?.jsonPrimitive?.contentOrNull.orEmpty()
        val itemEntities = projection.items.map { it.toEntity(envId, projection.threadId) }
        val pending = projection.requests.filter { it.status == "pending" }.map { it.toEntity(envId, projection.threadId) }
        val bounded = snapshot.isBoundedSnapshot()
        var verify = false
        db.withTransaction {
            db.threadItems().replaceThreadItems(envId, projection.threadId, itemEntities)
            // Preserve explicit resolutions, but accept a different late request.
            val open = pending.filter {
                val status = db.pendingRequests().getStatus(envId, projection.threadId, it.requestId)
                if (status == null) verify = true
                status !in terminalStatuses
            }
            if (bounded) {
                val ids = open.mapTo(mutableSetOf()) { it.requestId }
                verify = verify || db.threads().getRequestBadges(envId, projection.threadId).any {
                    (it.hasPendingRequest && it.pendingRequestId !in ids) ||
                        (it.detailId != null && it.detailId !in ids)
                }
                db.pendingRequests().upsertAll(open)
            } else {
                db.pendingRequests().insertMissing(open)
            }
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
        // A late snapshot can restore an omitted ID or omit a newer pending ID.
        // Confirm both cases with a fresh pair of reads, including during batch catch-up.
        if (verify) refreshBadges(projection.threadId)
    }

    // Keep the request read and write together with its turn so a concurrent answer
    // cannot be overwritten by an older pending event.
    private suspend fun applyThreadDomainEvent(threadId: String, envelope: JsonObject) {
        val event = envelope["event"] as? JsonObject ?: return
        val sequence = envelope["sequence"]?.jsonPrimitive?.longOrNull ?: return
        if (envelope["threadId"]?.jsonPrimitive?.contentOrNull?.let { it != threadId } == true ||
            event["threadId"]?.jsonPrimitive?.contentOrNull?.let { it != threadId } == true
        ) return
        val live = envelope.isLiveReceipt() && !event.isFallback() &&
            (event["payload"] as? JsonObject)?.isFallback() != true
        if (event["type"]?.jsonPrimitive?.contentOrNull == "thread.deleted") {
            if (live) {
                db.withTransaction { db.removeThread(envId, threadId) }
                notifier.cancelThreadRequests(envId, threadId)
            }
            return
        }
        val closed = persistThreadDomainEvent(threadId, sequence, event, live) ?: return
        notifier.cancelPendingRequest(envId, threadId, closed)
        refreshBadges(threadId)
    }

    private suspend fun persistThreadDomainEvent(
        threadId: String, sequence: Long, event: JsonObject, live: Boolean,
    ) = db.withTransaction {
        var closed: String? = null
        val type = event["type"]?.jsonPrimitive?.contentOrNull
        val payload = event["payload"] as? JsonObject
        when (type) {
            "turn-item.updated" -> {
                if (payload != null) {
                    val itemType = payload["type"]?.jsonPrimitive?.contentOrNull
                    if (itemType == "approval_request" || itemType == "user_input_request") {
                        closed = applyRequestUpdate(threadId, payload, isTurn = true, live)
                    }
                    val nextOrd = db.threadItems().getMaxOrdinal(envId, threadId) + 1
                    T3ProtocolParser.parseTurnItem(payload, fallbackOrdinal = nextOrd)?.let { parsed ->
                        val row = parsed.toEntity(envId, threadId)
                        if (row.type == "user_message" || row.type == "assistant_message") {
                            db.threadItems().saveMessage(row, turnItemId = payload.getValue("id").jsonPrimitive.content)
                        } else if (row.type == "user_input_request" && row.status in setOf("waiting", "pending", "running")) {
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
                        }
                    }
                }
            }
            "runtime-request.updated" -> {
                if (payload != null) closed = applyRequestUpdate(threadId, payload, isTurn = false, live)
            }
            "run.created", "run.updated" -> {
                if (payload != null) {
                    val status = payload["status"]?.jsonPrimitive?.contentOrNull
                    val runId = payload["id"]?.jsonPrimitive?.contentOrNull
                    val isActive = status in setOf("queued", "preparing", "starting", "running", "waiting")
                    db.threads().updateRuntimeMeta(
                        envId = envId,
                        threadId = threadId,
                        status = status,
                        activeRunId = if (isActive) runId else null,
                        title = null,
                    )
                }
            }
        }
        if (live) db.threads().updateSyncedSequence(envId, threadId, sequence)
        closed
    }

    private suspend fun applyRequestUpdate(threadId: String, payload: JsonObject, isTurn: Boolean, live: Boolean): String? {
        val parsed = T3ProtocolParser.parseRuntimeRequest(payload, linkedItem = payload.takeIf { isTurn }) ?: return null
        val next = parsed.toEntity(envId, threadId)
        val closed = next.requestId.takeIf { next.status != "pending" }
        if (closed != null && (!live ||
            payload["status"]?.jsonPrimitive?.contentOrNull !in setOf("resolved", "cancelled", "expired", "completed")
        )) return null
        val existing = db.pendingRequests().getById(envId, threadId, parsed.requestId)
        if (existing == null) {
            db.pendingRequests().upsert(next)
            return closed
        }
        val merged = (if (isTurn) existing else next).copy(
            status = if (existing.status != "pending" && (isTurn || next.kind == "user_input")) existing.status else next.status,
            title = if (!isTurn && next.title == "Approval Required") existing.title else next.title,
            prompt = next.prompt ?: existing.prompt,
            reason = next.reason ?: existing.reason,
            payloadJson = if (next.kind == "user_input") {
                val previous = runCatching { json.parseToJsonElement(existing.payloadJson).jsonObject }.getOrNull()
                T3ProtocolParser.questionPayload(payload, previous)
            } else next.payloadJson,
        )
        db.pendingRequests().upsert(merged)
        return closed
    }

    private suspend fun runOutboxLoop(socket: EffectRpcSocket) {
        for (ignored in outboxTrigger) {
            val pending = db.outbox().getPendingForEnvironment(envId)
            for (item in pending) {
                db.outbox().updateStatus(item.commandId, "sending", null)
                val cmd = T3Commands.messageDispatch(
                    commandId = item.commandId,
                    threadId = item.threadId,
                    messageId = item.messageId,
                    text = item.text,
                    dispatchMode = item.dispatchMode,
                    targetRunId = item.targetRunId,
                    modelSelectionJson = item.modelSelectionJson,
                )
                try {
                    socket.call(T3RpcMethods.DISPATCH_COMMAND, cmd)
                    db.outbox().delete(item.commandId)
                } catch (err: Throwable) {
                    if (err is CancellationException) throw err
                    // Keep pending if socket dropped; mark failed only on explicit server rejection.
                    if (err is RpcFailureException) {
                        db.outbox().updateStatus(item.commandId, "failed", err.message)
                    } else {
                        db.outbox().updateStatus(item.commandId, "pending", err.message)
                        break
                    }
                }
            }
        }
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

    private fun ParsedThreadShell.toEntity(envId: String, previous: ShellCursorRow?) = ThreadEntity(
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
        // A list clear alone cannot disprove the last positive report.
        hasPendingRequest = hasPendingRequest || previous?.hasPendingRequest == true,
        pendingRequestKind = if (hasPendingRequest) pendingRequestKind else previous?.pendingRequestKind,
        pendingRequestId = if (hasPendingRequest) pendingRequestId else previous?.pendingRequestId,
        hasActionablePlan = hasActionablePlan,
        pinnedAt = pinnedAt,
        archivedAt = archivedAt,
        settledOverride = settledOverride,
        settledAt = settledAt,
        linkedPrUrl = linkedPrUrl,
        linkedPrNumber = linkedPrNumber,
        linkedPrState = linkedPrState,
        isSubagent = isSubagent,
        lastSyncedSequence = previous?.lastSyncedSequence,
        historyCursor = previous?.historyCursor,
        updatedAt = updatedAt,
        createdAt = createdAt,
        lastVisitedAt = lastVisitedAt,
    )

    private fun ParsedTurnItem.toEntity(envId: String, threadId: String) = ThreadItemEntity(
        environmentId = envId,
        threadId = threadId,
        itemId = itemId,
        ordinal = ordinal,
        type = type,
        role = role,
        title = title,
        text = text,
        detailJson = detailJson,
        streaming = streaming,
        status = status,
        createdAt = createdAt,
        updatedAt = updatedAt,
    )
}
