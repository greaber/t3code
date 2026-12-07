package codes.t3.android.protocol

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

data class T3LinkStatus(
    val started: Boolean = false,
    val connected: Boolean = false,
    val nodeId: String? = null,
    val transport: String? = null,
    val negotiatedKx: String? = null,
    val rttMs: Long? = null,
    val knownNodes: Int = 0,
    val pendingOutbox: Int = 0,
    val lastError: String? = null,
)

/**
 * JNI bridge to the Rust `t3-link-ffi` crate (`libt3_link_ffi.so`).
 *
 * Runs the post-quantum QUIC (+ BBR + stream-demux + TLS/TCP fallback) client proxy in-process
 * bound to `http://127.0.0.1:<port>` without consuming Android's VPN (`VpnService`) slot.
 */
object T3LinkNative {
    const val SCHEME: String = "t3link://"
    const val CLUSTER_TOKEN_SENTINEL: String = "t3-link-cluster"

    private val loaded = AtomicBoolean(false)
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    fun isVirtualUrl(url: String): Boolean = url.startsWith(SCHEME, ignoreCase = true)

    fun isPairInviteUri(raw: String): Boolean {
        val trimmed = raw.trim()
        return trimmed.startsWith("t3code://link-pair?", ignoreCase = true) ||
            trimmed.startsWith("t3link://pair?", ignoreCase = true)
    }

    /**
     * Resolves a stable `t3link://<node_id>` (or `t3link://default`) URL stored in Room against
     * the current ephemeral loopback URL returned by [start] (e.g. `http://127.0.0.1:41235`).
     * Non-`t3link://` URLs are returned unchanged; returns `null` when `t3-link` is not running.
     */
    fun resolveBaseUrl(storedUrl: String, loopbackBaseUrl: String?): String? {
        if (!isVirtualUrl(storedUrl)) return storedUrl
        val base = loopbackBaseUrl?.trimEnd('/')?.takeIf { it.isNotEmpty() } ?: return null
        val nodeId = storedUrl.substring(SCHEME.length).trim().trim('/')
        return if (nodeId.isEmpty() || nodeId.equals("default", ignoreCase = true)) {
            base
        } else {
            "$base/nodes/$nodeId"
        }
    }

    fun parseStatus(rawJson: String, json: Json = T3AuthClient.DefaultJson): T3LinkStatus {
        val obj = runCatching { json.parseToJsonElement(rawJson).jsonObject }.getOrNull()
            ?: return T3LinkStatus()
        val nodeId = obj["node_id"]?.jsonPrimitive?.contentOrNull
        val started = obj["started"]?.jsonPrimitive?.booleanOrNull ?: (nodeId != null)
        return T3LinkStatus(
            started = started,
            connected = obj["connected"]?.jsonPrimitive?.booleanOrNull == true,
            nodeId = nodeId,
            transport = obj["transport"]?.jsonPrimitive?.contentOrNull,
            negotiatedKx = obj["negotiated_kx"]?.jsonPrimitive?.contentOrNull,
            rttMs = obj["rtt_ms"]?.jsonPrimitive?.longOrNull,
            knownNodes = obj["known_nodes"]?.jsonPrimitive?.intOrNull ?: 0,
            pendingOutbox = obj["pending_outbox"]?.jsonPrimitive?.intOrNull ?: 0,
            lastError = obj["last_error"]?.jsonPrimitive?.contentOrNull,
        )
    }

    fun ensureLoaded(): Boolean {
        if (loaded.get()) return true
        return runCatching {
            System.loadLibrary("t3_link_ffi")
            loaded.set(true)
            true
        }.getOrDefault(false)
    }

    /**
     * Starts the embedded `t3-link` client proxy using a JSON-serialized `NodeConfig`.
     * Returns the loopback base URL (e.g. `http://127.0.0.1:41235`).
     */
    fun start(configJson: String): Result<String> {
        if (!ensureLoaded()) {
            return Result.failure(UnsatisfiedLinkError("libt3_link_ffi.so is not bundled in this APK"))
        }
        val result = nativeStart(configJson)
        return if (result.startsWith("ERROR:")) {
            Result.failure(IllegalStateException(result.removePrefix("ERROR:").trim()))
        } else {
            Result.success(result)
        }
    }

    /**
     * Redeems a single-use `t3code://link-pair?...` URI over cert-pinned PQ QUIC/TLS and returns
     * the JSON-encoded `NodeConfig` minted by the hub.
     */
    fun claimInvite(uri: String): Result<String> {
        if (!ensureLoaded()) {
            return Result.failure(UnsatisfiedLinkError("libt3_link_ffi.so is not bundled in this APK"))
        }
        val result = nativeClaimInvite(uri.trim())
        return if (result.startsWith("ERROR:")) {
            Result.failure(IllegalStateException(result.removePrefix("ERROR:").trim()))
        } else {
            Result.success(result)
        }
    }

    /** Triggers live QUIC UDP socket rebinding on Wi-Fi <-> cellular transitions. */
    fun rebindNetwork(): Boolean = loaded.get() && nativeRebindNetwork()

    /** Returns live status JSON (`connected`, `transport`, `negotiated_kx`, `rtt_ms`, `pending_outbox`). */
    fun statusJson(): String = if (loaded.get()) nativeStatusJson() else """{"started":false,"connected":false}"""

    fun status(): T3LinkStatus = parseStatus(statusJson())

    fun stop() {
        if (loaded.get()) {
            nativeStop()
        }
    }

    /**
     * Registers an Android `NetworkCallback` so network handoffs automatically migrate the
     * active QUIC connection without waiting for TCP idle timeouts or showing reconnect banners.
     */
    fun bindNetworkMigration(context: Context) {
        val cm = context.getSystemService(ConnectivityManager::class.java) ?: return
        unbindNetworkMigration(context)
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                rebindNetwork()
            }

            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) {
                    rebindNetwork()
                }
            }
        }
        val req = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        cm.registerNetworkCallback(req, callback)
        networkCallback = callback
    }

    fun unbindNetworkMigration(context: Context) {
        val prev = networkCallback ?: return
        val cm = context.getSystemService(ConnectivityManager::class.java) ?: return
        runCatching { cm.unregisterNetworkCallback(prev) }
        networkCallback = null
    }

    @JvmStatic
    private external fun nativeStart(configJson: String): String

    @JvmStatic
    private external fun nativeClaimInvite(uri: String): String

    @JvmStatic
    private external fun nativeRebindNetwork(): Boolean

    @JvmStatic
    private external fun nativeStatusJson(): String

    @JvmStatic
    private external fun nativeStop()
}
