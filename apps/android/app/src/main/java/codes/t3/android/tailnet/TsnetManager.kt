package codes.t3.android.tailnet

import android.content.Context
import android.net.ConnectivityManager
import android.util.Log
import codes.t3.android.data.T3Database
import codes.t3.android.data.TailnetEntity
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URI
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChangedBy
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Credentials
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

internal fun Flow<List<TailnetEntity>>.reconciliationChanges() =
    map { rows -> rows.filter { it.enabled } }
        .distinctUntilChangedBy { enabled -> enabled.associate { it.id to it.hostname } }

@Serializable
data class TailnetRuntimeState(
    val id: String,
    val hostname: String = "t3-android",
    val status: String = "stopped", // starting | needs_login | running | stopped | error
    val authUrl: String? = null,
    val tailnetName: String? = null,
    val magicDnsSuffix: String? = null,
    val selfDnsName: String? = null,
    val selfIp: String? = null,
    val proxyPort: Int = 0,
    val lastError: String? = null,
)

/**
 * Manages the embedded userspace Tailscale (`tsnet`) helper binary (`libt3tsnet.so`).
 *
 * Runs completely in userspace with zero Android `VpnService`, so:
 *  - NordVPN (or any other system VPN) stays connected 24/7 with no conflict.
 *  - Multiple tailnets (e.g. work + personal) run side-by-side in one app.
 *  - Each tailnet exposes a secret-authenticated loopback HTTP CONNECT proxy on `127.0.0.1`
 *    so OkHttp tunnels HTTPS + WebSockets straight through `tsnet.Server.Dial()`.
 */
class TsnetManager(
    private val appContext: Context,
    private val db: T3Database,
    private val baseHttpClient: OkHttpClient,
    private val onTailnetReady: () -> Unit,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val processMutex = Mutex()
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }
    private val controlClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(5, TimeUnit.SECONDS)
        .build()

    @Volatile
    private var process: Process? = null

    @Volatile
    private var controlPort: Int = 0

    @Volatile
    private var controlSecret: String = ""

    private val proxyClients = ConcurrentHashMap<String, Pair<Int, OkHttpClient>>()
    private val startedIds = ConcurrentHashMap.newKeySet<String>()
    private val previousStatuses = ConcurrentHashMap<String, String>()

    private val _runtimeStates = MutableStateFlow<Map<String, TailnetRuntimeState>>(emptyMap())
    val runtimeStates: StateFlow<Map<String, TailnetRuntimeState>> = _runtimeStates.asStateFlow()

    private val _helperError = MutableStateFlow<String?>(null)
    val helperError: StateFlow<String?> = _helperError.asStateFlow()

    @Volatile
    private var started = false

    fun start() {
        if (started) return
        started = true
        scope.launch {
            db.tailnets().observeAll().reconciliationChanges().collect { entities ->
                reconcileTailnets(entities)
            }
        }
        scope.launch {
            pollLoop()
        }
    }

    suspend fun addTailnet(label: String = "Tailnet", hostname: String = defaultHostname()): TailnetEntity =
        withContext(Dispatchers.IO) {
            val cleanLabel = label.trim().ifEmpty { "Tailnet" }
            val cleanHost = hostname.trim().ifEmpty { defaultHostname() }
            val entity = TailnetEntity(
                id = "tn:${UUID.randomUUID()}",
                label = cleanLabel,
                hostname = cleanHost,
                enabled = true,
            )
            db.tailnets().upsert(entity)
            ensureStartedAndSync(entity)
            refreshStatesNow()
            entity
        }

    suspend fun removeTailnet(id: String, logout: Boolean = true) {
        withContext(Dispatchers.IO) {
            runCatching {
                if (isProcessAlive()) {
                    postControl(
                        "/tailnets/stop",
                        buildJsonObject {
                            put("id", id)
                            put("logout", logout)
                        },
                    )
                }
            }
            startedIds.remove(id)
            previousStatuses.remove(id)
            proxyClients.remove(id)
            runCatching { File(appContext.filesDir, "tsnet/$id").deleteRecursively() }
            db.tailnets().deleteById(id)
            refreshStatesNow()
        }
    }

    suspend fun triggerLogin(id: String) {
        withContext(Dispatchers.IO) {
            val entity = db.tailnets().getById(id) ?: return@withContext
            ensureStartedAndSync(entity)
            runCatching {
                postControl("/tailnets/login", buildJsonObject { put("id", id) })
            }
            refreshStatesNow()
        }
    }

    fun updateSystemDns() {
        scope.launch {
            if (!isProcessAlive()) return@launch
            val netInfo = querySystemNetworkInfo()
            runCatching {
                postControl(
                    "/dns",
                    buildJsonObject {
                        put(
                            "servers",
                            buildJsonArray {
                                netInfo.dnsServers.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) }
                            },
                        )
                        if (!netInfo.interfaceName.isNullOrBlank()) {
                            put("interfaceName", netInfo.interfaceName)
                        }
                        if (netInfo.addresses.isNotEmpty()) {
                            put(
                                "addresses",
                                buildJsonArray {
                                    netInfo.addresses.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) }
                                },
                            )
                        }
                    },
                )
            }
        }
    }

    fun httpClientFor(baseUrl: String, explicitTailnetId: String? = null): OkHttpClient {
        val match = resolveTailnet(baseUrl, explicitTailnetId) ?: return baseHttpClient
        if (match.proxyPort <= 0 || controlSecret.isBlank()) return baseHttpClient
        val cached = proxyClients[match.id]
        if (cached != null && cached.first == match.proxyPort) {
            return cached.second
        }
        val credential = Credentials.basic("t3", controlSecret)
        val proxied = baseHttpClient.newBuilder()
            .proxy(Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", match.proxyPort)))
            .proxyAuthenticator { _, response ->
                if (response.request.header("Proxy-Authorization") != null) {
                    null
                } else {
                    response.request.newBuilder()
                        .header("Proxy-Authorization", credential)
                        .build()
                }
            }
            .build()
        proxyClients[match.id] = match.proxyPort to proxied
        return proxied
    }

    fun routeLabelFor(baseUrl: String, explicitTailnetId: String? = null): String? {
        val match = resolveTailnet(baseUrl, explicitTailnetId) ?: return null
        return match.tailnetName?.ifBlank { null } ?: match.magicDnsSuffix?.ifBlank { null } ?: "Tailscale"
    }

    fun resolveTailnet(baseUrl: String, explicitTailnetId: String? = null): TailnetRuntimeState? {
        val host = extractHost(baseUrl) ?: return null
        return resolveTailnetForHost(host, explicitTailnetId, _runtimeStates.value.values)
    }

    private suspend fun reconcileTailnets(enabled: List<TailnetEntity>) {
        val enabledIds = enabled.map { it.id }.toSet()

        if (enabled.isEmpty()) {
            stopProcess()
            _runtimeStates.value = emptyMap()
            return
        }

        if (!ensureProcessRunning()) return

        // Stop any disabled/deleted tailnets
        for (runningId in startedIds.toList()) {
            if (runningId !in enabledIds) {
                runCatching {
                    postControl(
                        "/tailnets/stop",
                        buildJsonObject {
                            put("id", runningId)
                            put("logout", false)
                        },
                    )
                }
                startedIds.remove(runningId)
                proxyClients.remove(runningId)
            }
        }

        for (entity in enabled) {
            ensureStartedAndSync(entity)
        }
        refreshStatesNow()
    }

    private suspend fun ensureStartedAndSync(entity: TailnetEntity) {
        if (!ensureProcessRunning()) return
        if (entity.id in startedIds) return
        val dir = File(appContext.filesDir, "tsnet/${entity.id}").apply { mkdirs() }
        runCatching {
            postControl(
                "/tailnets/start",
                buildJsonObject {
                    put("id", entity.id)
                    put("hostname", entity.hostname.ifBlank { defaultHostname() })
                    put("dir", dir.absolutePath)
                },
            )
            startedIds.add(entity.id)
        }.onFailure { err ->
            Log.w(TAG, "Failed to start tailnet ${entity.id}: ${err.message}")
            _helperError.value = err.message
        }
    }

    private suspend fun pollLoop() {
        while (true) {
            val anyPending = _runtimeStates.value.values.any {
                it.status == "starting" || it.status == "needs_login"
            }
            delay(if (anyPending) 1_500L else 6_000L)
            val entities = runCatching { db.tailnets().getAll() }.getOrDefault(emptyList())
            val enabled = entities.filter { it.enabled }
            if (enabled.isEmpty()) continue
            if (!isProcessAlive()) {
                startedIds.clear()
                proxyClients.clear()
                reconcileTailnets(enabled)
            } else {
                refreshStatesNow()
            }
        }
    }

    private suspend fun refreshStatesNow() {
        if (!isProcessAlive()) return
        val body = runCatching { getControl("/tailnets") }.getOrNull() ?: return
        val root = runCatching { json.parseToJsonElement(body).jsonObject }.getOrNull() ?: return
        val arr = root["tailnets"] as? JsonArray ?: return

        val nextMap = LinkedHashMap<String, TailnetRuntimeState>()
        var newlyReady = false
        for (elem in arr) {
            val obj = elem as? JsonObject ?: continue
            val state = TailnetRuntimeState(
                id = obj["id"]?.jsonPrimitive?.contentOrNull ?: continue,
                hostname = obj["hostname"]?.jsonPrimitive?.contentOrNull ?: "t3-android",
                status = obj["status"]?.jsonPrimitive?.contentOrNull ?: "starting",
                authUrl = obj["authUrl"]?.jsonPrimitive?.contentOrNull,
                tailnetName = obj["tailnetName"]?.jsonPrimitive?.contentOrNull,
                magicDnsSuffix = obj["magicDnsSuffix"]?.jsonPrimitive?.contentOrNull,
                selfDnsName = obj["selfDnsName"]?.jsonPrimitive?.contentOrNull,
                selfIp = obj["selfIp"]?.jsonPrimitive?.contentOrNull,
                proxyPort = obj["proxyPort"]?.jsonPrimitive?.intOrNull ?: 0,
                lastError = obj["lastError"]?.jsonPrimitive?.contentOrNull,
            )
            nextMap[state.id] = state

            val prev = previousStatuses.put(state.id, state.status)
            if (state.status == "running") {
                if (prev != "running") {
                    newlyReady = true
                }
                if (state.tailnetName != null || state.magicDnsSuffix != null || state.selfIp != null) {
                    runCatching {
                        db.tailnets().updateMetadata(
                            id = state.id,
                            tailnetName = state.tailnetName,
                            magicDnsSuffix = state.magicDnsSuffix,
                            selfIp = state.selfIp,
                        )
                    }
                }
            }
        }
        _runtimeStates.value = nextMap
        if (newlyReady) {
            onTailnetReady()
        }
    }

    private suspend fun ensureProcessRunning(): Boolean = processMutex.withLock {
        if (isProcessAlive()) return true
        val binary = File(appContext.applicationInfo.nativeLibraryDir, "libt3tsnet.so")
        if (!binary.exists()) {
            _helperError.value = "Built-in Tailscale binary missing on this device ABI."
            return false
        }

        val dnsServers = querySystemDnsServers().joinToString(",")
        return try {
            val proc = ProcessBuilder(
                binary.absolutePath,
                "--dns=$dnsServers",
                "--watch-stdin=true",
            )
                .redirectErrorStream(false)
                .start()

            // Drain stderr so the Go helper never blocks on pipe buffers.
            Thread({
                runCatching {
                    BufferedReader(InputStreamReader(proc.errorStream)).use { reader ->
                        while (true) {
                            val line = reader.readLine() ?: break
                            Log.d(TAG, line)
                        }
                    }
                }
            }, "t3-tsnet-stderr").apply { isDaemon = true }.start()

            val stdoutReader = BufferedReader(InputStreamReader(proc.inputStream))
            val readyLine = stdoutReader.readLine()
                ?: throw IllegalStateException("tsnet helper exited before READY")
            if (!readyLine.startsWith("READY ")) {
                throw IllegalStateException("Unexpected tsnet helper output: $readyLine")
            }
            val meta = json.parseToJsonElement(readyLine.removePrefix("READY ").trim()).jsonObject
            controlPort = meta["controlPort"]?.jsonPrimitive?.intOrNull
                ?: throw IllegalStateException("Missing controlPort")
            controlSecret = meta["secret"]?.jsonPrimitive?.contentOrNull
                ?: throw IllegalStateException("Missing secret")
            process = proc
            _helperError.value = null
            Log.i(TAG, "Started embedded tsnet helper on 127.0.0.1:$controlPort")
            updateSystemDns()
            true
        } catch (err: Throwable) {
            Log.e(TAG, "Could not start tsnet helper", err)
            _helperError.value = err.message ?: "Could not start built-in Tailscale"
            false
        }
    }

    private suspend fun stopProcess() = processMutex.withLock {
        val proc = process
        process = null
        controlPort = 0
        controlSecret = ""
        startedIds.clear()
        proxyClients.clear()
        runCatching { proc?.destroy() }
    }

    private fun isProcessAlive(): Boolean {
        val proc = process ?: return false
        return proc.isAlive && controlPort > 0 && controlSecret.isNotBlank()
    }

    private fun getControl(path: String): String {
        val req = Request.Builder()
            .url("http://127.0.0.1:$controlPort$path")
            .get()
            .header("X-T3-Control-Secret", controlSecret)
            .build()
        controlClient.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("tsnet control $path failed (${resp.code}): $text")
            }
            return text
        }
    }

    private fun postControl(path: String, payload: JsonObject): String {
        val req = Request.Builder()
            .url("http://127.0.0.1:$controlPort$path")
            .post(payload.toString().toRequestBody(JSON_MEDIA_TYPE))
            .header("X-T3-Control-Secret", controlSecret)
            .build()
        controlClient.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("tsnet control $path failed (${resp.code}): $text")
            }
            return text
        }
    }

    private data class SystemNetworkInfo(
        val dnsServers: List<String>,
        val interfaceName: String?,
        val addresses: List<String>,
    )

    private fun querySystemDnsServers(): List<String> = querySystemNetworkInfo().dnsServers

    private fun querySystemNetworkInfo(): SystemNetworkInfo {
        val cm = appContext.getSystemService(ConnectivityManager::class.java)
        val lp = runCatching { cm?.getLinkProperties(cm.activeNetwork) }.getOrNull()
        val dnsFromAndroid = lp?.dnsServers?.mapNotNull { it.hostAddress }.orEmpty()
        val addrs = lp?.linkAddresses?.mapNotNull { la ->
            val host = la.address?.hostAddress ?: return@mapNotNull null
            "$host/${la.prefixLength}"
        }.orEmpty()
        return SystemNetworkInfo(
            dnsServers = (dnsFromAndroid + listOf("1.1.1.1", "8.8.8.8")).distinct(),
            interfaceName = lp?.interfaceName,
            addresses = addrs,
        )
    }

    private fun defaultHostname(): String {
        val raw = android.os.Build.MODEL.orEmpty().lowercase()
            .replace(Regex("[^a-z0-9]+"), "-")
            .trim('-')
        return if (raw.isNotEmpty()) "t3-$raw".take(32) else "t3-android"
    }

    companion object {
        private const val TAG = "T3Tsnet"
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

        fun extractHost(baseUrl: String): String? {
            val normalized = if ("://" in baseUrl) baseUrl else "https://$baseUrl"
            return runCatching { URI(normalized).host?.lowercase() }.getOrNull()
        }

        fun isTailscaleCgnatIp(host: String): Boolean {
            val parts = host.split('.')
            if (parts.size != 4) return false
            val a = parts[0].toIntOrNull() ?: return false
            val b = parts[1].toIntOrNull() ?: return false
            return a == 100 && b in 64..127
        }

        fun resolveTailnetForHost(
            host: String,
            explicitTailnetId: String?,
            runtimes: Collection<TailnetRuntimeState>,
        ): TailnetRuntimeState? {
            val running = runtimes.filter { it.status == "running" && it.proxyPort > 0 }
            if (running.isEmpty()) return null

            if (!explicitTailnetId.isNullOrBlank()) {
                running.firstOrNull { it.id == explicitTailnetId }?.let { return it }
            }

            val lowerHost = host.lowercase().trimEnd('.')
            running.firstOrNull { rt ->
                val suffix = rt.magicDnsSuffix?.lowercase()?.trimEnd('.')
                !suffix.isNullOrBlank() && (lowerHost == suffix || lowerHost.endsWith(".$suffix"))
            }?.let { return it }

            if ((lowerHost.endsWith(".ts.net") || isTailscaleCgnatIp(lowerHost)) && running.size == 1) {
                return running.first()
            }

            return null
        }
    }
}
