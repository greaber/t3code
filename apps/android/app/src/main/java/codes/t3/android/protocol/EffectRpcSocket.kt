package codes.t3.android.protocol

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

class RpcFailureException(
    val tag: String,
    message: String,
    val rawCause: JsonElement? = null,
) : Exception(message)

enum class SocketLifecycleState {
    Connecting,
    Open,
    Closed,
}

/**
 * Speaks Effect RPC JSON (`RpcSerialization.layerJson`) + `\u001e` `frameParts=1` reassembly
 * over OkHttp WebSocket (with native `permessage-deflate` compression).
 */
class EffectRpcSocket(
    private val httpClient: OkHttpClient,
    private val wsUrl: String,
    private val scope: CoroutineScope,
    private val json: Json = T3AuthClient.DefaultJson,
    private val pingIntervalMs: Long = 20_000L,
    private val pingTimeoutMs: Long = 15_000L,
) {
    companion object {
        private const val FRAME_PART_PREFIX = '\u001e'
    }

    private val nextRequestId = AtomicLong(1L)
    private val unaryWaiters = ConcurrentHashMap<String, CompletableDeferred<JsonElement>>()
    private val streamChannels = ConcurrentHashMap<String, Channel<JsonElement>>()

    private val openDeferred = CompletableDeferred<Unit>()
    private val closedDeferred = CompletableDeferred<Throwable?>()

    private val _state = MutableStateFlow(SocketLifecycleState.Connecting)
    val state: StateFlow<SocketLifecycleState> = _state.asStateFlow()

    @Volatile
    private var webSocket: WebSocket? = null

    @Volatile
    private var lastInboundAtMs: Long = System.currentTimeMillis()

    private var heartbeatJob: Job? = null
    private val framePartBuffer = StringBuilder()

    suspend fun connect(timeoutMs: Long = 15_000L) {
        val request = Request.Builder()
            .url(wsUrl)
            .build()

        webSocket = httpClient.newWebSocket(request, Listener())
        try {
            withTimeoutOrNull(timeoutMs) { openDeferred.await() }
                ?: throw java.net.SocketTimeoutException("WebSocket connection timed out")
            startHeartbeat()
        } catch (error: Throwable) {
            webSocket?.cancel()
            throw error
        }
    }

    suspend fun awaitClosed(): Throwable? = closedDeferred.await()

    fun close(reason: String = "Client closed") {
        heartbeatJob?.cancel()
        webSocket?.close(1000, reason)
        markClosed(null)
    }

    suspend fun call(
        tag: String,
        payload: JsonElement = JsonObject(emptyMap()),
        timeoutMs: Long = 25_000L,
    ): JsonElement {
        openDeferred.await()
        val id = nextRequestId.getAndIncrement().toString()
        val deferred = CompletableDeferred<JsonElement>()
        unaryWaiters[id] = deferred

        val sent = sendRequest(id = id, tag = tag, payload = payload)
        if (!sent) {
            unaryWaiters.remove(id)
            throw IllegalStateException("WebSocket is not open for RPC $tag")
        }

        return try {
            withTimeoutOrNull(timeoutMs) { deferred.await() }
                ?: throw java.net.SocketTimeoutException("The server did not reply in time.")
        } finally {
            // Normal exits already removed their waiter. A deadline or caller cancellation
            // only interrupts this request and must leave the other streams running.
            if (unaryWaiters.remove(id) != null) sendInterrupt(id)
        }
    }

    fun subscribe(
        tag: String,
        payload: JsonElement = JsonObject(emptyMap()),
    ): Flow<JsonElement> = channelFlow {
        openDeferred.await()
        val id = nextRequestId.getAndIncrement().toString()
        val channel = Channel<JsonElement>(capacity = Channel.UNLIMITED)
        streamChannels[id] = channel

        val sent = sendRequest(id = id, tag = tag, payload = payload)
        if (!sent) {
            streamChannels.remove(id)
            channel.close(IllegalStateException("WebSocket is not open for stream $tag"))
            throw IllegalStateException("WebSocket is not open for stream $tag")
        }

        try {
            for (item in channel) {
                send(item)
            }
        } finally {
            streamChannels.remove(id)
            channel.close()
            sendInterrupt(id)
        }
    }

    private fun sendRequest(id: String, tag: String, payload: JsonElement): Boolean {
        val frame = buildJsonObject {
            put("_tag", "Request")
            put("id", id)
            put("tag", tag)
            put("payload", payload)
            put("headers", buildJsonArray {
                if (tag == T3RpcMethods.DISPATCH_COMMAND) {
                    when ((payload as? JsonObject)?.get("type")?.jsonPrimitive?.contentOrNull) {
                        "message.dispatch", "runtime-request.respond", "thread.user-input.dismiss" ->
                            add(buildJsonArray {
                                add(JsonPrimitive("x-t3-live-only"))
                                add(JsonPrimitive("1"))
                            })
                    }
                }
            })
        }
        return webSocket?.send(json.encodeToString(JsonObject.serializer(), frame)) == true
    }

    private fun sendAck(requestId: String) {
        val frame = buildJsonObject {
            put("_tag", "Ack")
            put("requestId", requestId)
        }
        webSocket?.send(json.encodeToString(JsonObject.serializer(), frame))
    }

    private fun sendInterrupt(requestId: String) {
        if (_state.value != SocketLifecycleState.Open) return
        val frame = buildJsonObject {
            put("_tag", "Interrupt")
            put("requestId", requestId)
        }
        webSocket?.send(json.encodeToString(JsonObject.serializer(), frame))
    }

    private fun sendPing() {
        val frame = buildJsonObject { put("_tag", "Ping") }
        webSocket?.send(json.encodeToString(JsonObject.serializer(), frame))
    }

    fun hasRecentTraffic(): Boolean = _state.value == SocketLifecycleState.Open &&
        System.currentTimeMillis() - lastInboundAtMs in 0L..(pingIntervalMs + pingTimeoutMs)

    // A resumed socket may have died while Android suspended our normal heartbeat.
    // Probe before closing so a slow list alone never forces a reconnect.
    fun checkAfterStall() {
        scope.launch(Dispatchers.IO) { checkHeartbeat(3_000L) }
    }

    private suspend fun checkHeartbeat(timeoutMs: Long) {
        if (_state.value != SocketLifecycleState.Open) return
        val beforePing = lastInboundAtMs
        sendPing()
        delay(timeoutMs)
        if (_state.value == SocketLifecycleState.Open && lastInboundAtMs == beforePing) {
            webSocket?.cancel()
            markClosed(IllegalStateException("Server stopped responding to ping"))
        }
    }

    private fun startHeartbeat() {
        heartbeatJob?.cancel()
        heartbeatJob = scope.launch(Dispatchers.IO) {
            while (isActive && _state.value == SocketLifecycleState.Open) {
                delay(pingIntervalMs)
                checkHeartbeat(pingTimeoutMs)
            }
        }
    }

    private fun handleTextFrame(text: String) {
        lastInboundAtMs = System.currentTimeMillis()
        val wholeFrame = if (text.isNotEmpty() && text[0] == FRAME_PART_PREFIX) {
            framePartBuffer.append(text, 1, text.length)
            return
        } else if (framePartBuffer.isNotEmpty()) {
            framePartBuffer.append(text)
            val result = framePartBuffer.toString()
            framePartBuffer.setLength(0)
            result
        } else {
            text
        }

        val parsed = runCatching { json.parseToJsonElement(wholeFrame) }.getOrNull() ?: return
        val messages: List<JsonElement> = when (parsed) {
            is JsonArray -> parsed
            else -> listOf(parsed)
        }
        for (msg in messages) {
            val obj = msg as? JsonObject ?: continue
            dispatchEnvelope(obj)
        }
    }

    private fun dispatchEnvelope(obj: JsonObject) {
        when (obj["_tag"]?.jsonPrimitive?.contentOrNull) {
            "Pong" -> Unit
            "Ping" -> {
                val pong = buildJsonObject { put("_tag", "Pong") }
                webSocket?.send(json.encodeToString(JsonObject.serializer(), pong))
            }
            "Chunk" -> {
                val requestId = obj["requestId"]?.jsonPrimitive?.contentOrNull ?: return
                val channel = streamChannels[requestId]
                val values = obj["values"] as? JsonArray
                if (channel != null && values != null) {
                    for (value in values) {
                        channel.trySend(value)
                    }
                    sendAck(requestId)
                }
            }
            "Exit" -> {
                val requestId = obj["requestId"]?.jsonPrimitive?.contentOrNull ?: return
                val exit = obj["exit"] as? JsonObject
                val exitTag = exit?.get("_tag")?.jsonPrimitive?.contentOrNull
                if (exitTag == "Success") {
                    val value = exit["value"] ?: JsonNull
                    unaryWaiters.remove(requestId)?.complete(value)
                    streamChannels.remove(requestId)?.close()
                } else {
                    val cause = exit?.get("cause")
                    val err = RpcFailureException(
                        tag = requestId,
                        message = extractExitErrorMessage(cause) ?: "RPC failed",
                        rawCause = cause,
                    )
                    unaryWaiters.remove(requestId)?.completeExceptionally(err)
                    streamChannels.remove(requestId)?.close(err)
                }
            }
            "Defect" -> {
                val err = RpcFailureException(
                    tag = "defect",
                    // Socket errors reach the saved connection status. A defect can include RPC input.
                    message = "Server RPC defect",
                )
                markClosed(err)
            }
        }
    }

    private fun extractExitErrorMessage(cause: JsonElement?): String? {
        if (cause == null) return null
        val causes = when (cause) {
            is JsonArray -> cause
            is JsonObject -> listOf(cause)
            else -> return cause.toString()
        }
        for (entry in causes) {
            val obj = entry as? JsonObject ?: continue
            val errorObj = obj["error"] as? JsonObject ?: obj["defect"] as? JsonObject
            val msg = errorObj?.get("message")?.jsonPrimitive?.contentOrNull
                ?: errorObj?.get("_tag")?.jsonPrimitive?.contentOrNull
                ?: obj["defect"]?.jsonPrimitive?.contentOrNull
            if (!msg.isNullOrBlank()) return msg
        }
        return cause.toString().take(240)
    }

    private fun markClosed(error: Throwable?) {
        if (_state.value == SocketLifecycleState.Closed) return
        _state.value = SocketLifecycleState.Closed
        heartbeatJob?.cancel()
        val closeCause = error ?: IllegalStateException("WebSocket closed")
        if (!openDeferred.isCompleted) {
            openDeferred.completeExceptionally(closeCause)
        }
        for ((_, waiter) in unaryWaiters) {
            waiter.completeExceptionally(closeCause)
        }
        unaryWaiters.clear()
        for ((_, channel) in streamChannels) {
            channel.close(error)
        }
        streamChannels.clear()
        if (!closedDeferred.isCompleted) {
            closedDeferred.complete(error)
        }
    }

    private inner class Listener : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            lastInboundAtMs = System.currentTimeMillis()
            _state.value = SocketLifecycleState.Open
            openDeferred.complete(Unit)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            handleTextFrame(text)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(code, reason)
            markClosed(if (code == 1000) null else IllegalStateException("WS closing ($code): $reason"))
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            markClosed(if (code == 1000) null else IllegalStateException("WS closed ($code): $reason"))
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            markClosed(t)
        }
    }
}
