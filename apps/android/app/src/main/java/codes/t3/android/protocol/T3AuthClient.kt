package codes.t3.android.protocol

import java.net.URI
import java.net.URLDecoder
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.FormBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

@Serializable
data class ParsedServerInput(
    val baseUrl: String,
    val credential: String?,
    val suggestedLabel: String,
)

@Serializable
data class PairedEnvironmentCredentials(
    val baseUrl: String,
    val accessToken: String,
    val label: String,
    val requiresAuth: Boolean = true,
)

class T3AuthException(
    message: String,
    val statusCode: Int? = null,
    val isAuthInvalid: Boolean = false,
) : Exception(message)

class T3AuthClient(
    private val httpClientForUrl: (baseUrl: String, explicitTailnetId: String?) -> OkHttpClient,
    private val json: Json = DefaultJson,
) {
    constructor(
        httpClient: OkHttpClient,
        json: Json = DefaultJson,
    ) : this({ _, _ -> httpClient }, json)
    companion object {
        private const val GRANT_TYPE_TOKEN_EXCHANGE =
            "urn:ietf:params:oauth:grant-type:token-exchange"
        private const val TOKEN_TYPE_BOOTSTRAP =
            "urn:t3:params:oauth:token-type:environment-bootstrap"
        private const val TOKEN_TYPE_ACCESS =
            "urn:ietf:params:oauth:token-type:access_token"
        private val appLinkScheme = Regex("t3code(-[a-z]+)?")
        private val explicitScheme = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://")
        private val localHostPrefixes = listOf("localhost", "127.", "10.", "192.168.", "100.")

        val DefaultJson: Json = Json {
            ignoreUnknownKeys = true
            isLenient = true
            coerceInputValues = true
        }

        /**
         * Accepts a full pairing URL (e.g. `https://hetz.ts.net:3773/?token=abc` or
         * `http://10.0.2.2:3773/#token=abc` or `t3code://pair?url=...&token=...`) or
         * a bare host/URL plus an optional separate token.
         */
        fun parseServerInput(rawUrl: String, rawToken: String = ""): ParsedServerInput =
            parseServerInput(rawUrl, rawToken, allowAppLink = true)

        private fun parseServerInput(rawUrl: String, rawToken: String, allowAppLink: Boolean): ParsedServerInput {
            val uri = serverUri(rawUrl, direct = true)
            val queryParams = parseQueryParams(uri.rawQuery)
            val fragmentParams = parseQueryParams(uri.rawFragment?.removePrefix("?"))
            val linkToken = fragmentParams["token"]?.trim()?.ifEmpty { null }
                ?: queryParams["token"]?.trim()?.ifEmpty { null }
            val token = rawToken.trim().ifEmpty { null } ?: linkToken ?: listOf(
                queryParams["credential"], queryParams["code"],
                fragmentParams["credential"], fragmentParams["code"],
            ).firstNotNullOfOrNull { it?.trim()?.ifEmpty { null } }

            // Handle deep-link format: t3code://pair?pairingUrl=https://... or t3code://pair?url=...&token=...
            if (uri.scheme.lowercase().matches(appLinkScheme)) {
                require(allowAppLink && uri.authority == "pair" && (uri.path.isEmpty() || uri.path == "/")) {
                    "Invalid pairing link."
                }
                val nestedUrl = queryParams["pairingUrl"]
                    ?: queryParams["url"]
                    ?: queryParams["origin"]
                    ?: queryParams["host"]
                    ?: throw IllegalArgumentException("Pairing link is missing a server URL.")
                return parseServerInput(nestedUrl, token.orEmpty(), allowAppLink = false)
            }

            val hostedHost = queryParams["host"]
            val backend = if (hostedHost == null) uri else {
                // A query-selected host may only receive the token bundled with that link.
                require(linkToken != null) { "Hosted pairing link is missing its token." }
                serverUri(hostedHost, direct = false)
            }
            val scheme = when (backend.scheme.lowercase()) {
                "https", "wss" -> "https"
                "http", "ws" -> "http"
                else -> throw IllegalArgumentException("Unsupported server URL.")
            }
            val host = backend.host
            val portPart = if (backend.port != -1) ":${backend.port}" else ""
            val cleanBaseUrl = "$scheme://$host$portPart"
            val isIpAddress = host.all { it.isDigit() || it == '.' || it == ':' }
            val label = if (isIpAddress) host else host.substringBefore('.').ifBlank { host }

            return ParsedServerInput(
                baseUrl = cleanBaseUrl,
                credential = if (hostedHost == null) token else linkToken,
                suggestedLabel = label,
            )
        }

        private fun serverUri(raw: String, direct: Boolean): URI {
            val value = raw.trim().trimStart('/')
            require(value.isNotEmpty()) { "Server URL is required." }
            val url = when {
                explicitScheme.containsMatchIn(value) -> value
                direct && localHostPrefixes.any(value::startsWith) -> "http://$value"
                else -> "https://$value"
            }
            val uri = runCatching { URI(url) }.getOrNull()
            require(uri?.host != null && uri.userInfo == null && (uri.port == -1 || uri.port in 1..65535)) {
                "Invalid server URL."
            }
            require(uri.scheme.lowercase() in setOf("http", "https", "ws", "wss") ||
                (direct && uri.scheme.lowercase().matches(appLinkScheme))) { "Unsupported server URL." }
            return uri
        }

        private fun parseQueryParams(raw: String?): Map<String, String> {
            if (raw.isNullOrBlank()) return emptyMap()
            return buildMap {
                for (part in raw.split('&')) {
                    val key = URLDecoder.decode(part.substringBefore('='), "UTF-8")
                    putIfAbsent(key, URLDecoder.decode(part.substringAfter('=', ""), "UTF-8"))
                }
            }
        }

        fun buildWebSocketUrl(baseUrl: String, wsTicket: String?): String {
            val wsBase = when {
                baseUrl.startsWith("https://") -> "wss://${baseUrl.removePrefix("https://")}"
                baseUrl.startsWith("http://") -> "ws://${baseUrl.removePrefix("http://")}"
                else -> "wss://$baseUrl"
            }.trimEnd('/')

            val params = buildList {
                add("orchestrationProtocol=2")
                add("frameParts=1")
                if (!wsTicket.isNullOrBlank()) {
                    add("wsTicket=${java.net.URLEncoder.encode(wsTicket, "UTF-8")}")
                }
            }.joinToString("&")

            return "$wsBase/ws?$params"
        }
    }

    suspend fun pair(
        rawUrl: String,
        rawToken: String,
        customLabel: String = "",
        tailnetId: String? = null,
    ): PairedEnvironmentCredentials = withContext(Dispatchers.IO) {
        val parsed = parseServerInput(rawUrl, rawToken)
        val label = customLabel.trim().ifEmpty { parsed.suggestedLabel }
        val client = httpClientForUrl(parsed.baseUrl, tailnetId)

        // If no credential provided, check if the server allows unauthenticated access (e.g. unsafe-no-auth).
        if (parsed.credential == null) {
            val session = fetchSession(client, parsed.baseUrl, null)
            if (session.authenticated) {
                return@withContext PairedEnvironmentCredentials(
                    baseUrl = parsed.baseUrl,
                    accessToken = "",
                    label = label,
                    requiresAuth = false,
                )
            }
            throw T3AuthException(
                "This server requires a pairing token. Paste a pairing link or run `t3 pair` on the host.",
                statusCode = 401,
                isAuthInvalid = true,
            )
        }

        // First try exchanging the bootstrap/pairing credential for a long-lived Bearer access token.
        val formBody = FormBody.Builder()
            .add("grant_type", GRANT_TYPE_TOKEN_EXCHANGE)
            .add("subject_token", parsed.credential)
            .add("subject_token_type", TOKEN_TYPE_BOOTSTRAP)
            .add("requested_token_type", TOKEN_TYPE_ACCESS)
            .add("client_label", "T3 Android")
            .add("client_device_type", "mobile")
            .add("client_os", "Android")
            .build()

        val request = Request.Builder()
            .url("${parsed.baseUrl}/oauth/token")
            .post(formBody)
            .header("Accept", "application/json")
            .build()

        client.newCall(request).execute().use { response ->
            val bodyText = response.body?.string().orEmpty()
            if (response.isSuccessful) {
                val obj = json.parseToJsonElement(bodyText).jsonObject
                val accessToken = obj["access_token"]?.jsonPrimitive?.contentOrNull
                    ?: throw T3AuthException("Server returned an empty access token.", response.code)
                return@withContext PairedEnvironmentCredentials(
                    baseUrl = parsed.baseUrl,
                    accessToken = accessToken,
                    label = label,
                    requiresAuth = true,
                )
            }

            // If the user pasted an already-minted Bearer token directly, validate it via /api/auth/session.
            val directSession = runCatching { fetchSession(client, parsed.baseUrl, parsed.credential) }.getOrNull()
            if (directSession?.authenticated == true) {
                return@withContext PairedEnvironmentCredentials(
                    baseUrl = parsed.baseUrl,
                    accessToken = parsed.credential,
                    label = label,
                    requiresAuth = true,
                )
            }

            val detail = extractErrorDetail(bodyText) ?: "HTTP ${response.code}"
            throw T3AuthException(
                "Pairing failed: $detail",
                statusCode = response.code,
                isAuthInvalid = response.code == 401 || response.code == 403,
            )
        }
    }

    suspend fun mintWebSocketTicket(
        baseUrl: String,
        accessToken: String,
        tailnetId: String? = null,
    ): String? = withContext(Dispatchers.IO) {
        if (accessToken.isBlank()) {
            return@withContext null
        }

        val client = httpClientForUrl(baseUrl, tailnetId)
        // Try scoped /api/auth/websocket-ticket/rpc first, fall back to legacy /api/auth/websocket-ticket.
        val endpoints = listOf(
            "$baseUrl/api/auth/websocket-ticket/rpc",
            "$baseUrl/api/auth/websocket-ticket",
        )
        var lastError: T3AuthException? = null
        for (url in endpoints) {
            val request = Request.Builder()
                .url(url)
                .post("".toRequestBody(null))
                .header("Authorization", "Bearer $accessToken")
                .header("Accept", "application/json")
                .build()

            // The shared WebSocket client has no read timeout. Bound the HTTP handshake separately.
            val call = client.newCall(request)
            call.timeout().timeout(15, TimeUnit.SECONDS)
            call.execute().use { response ->
                val bodyText = response.body?.string().orEmpty()
                if (response.isSuccessful) {
                    val obj = json.parseToJsonElement(bodyText).jsonObject
                    val ticket = obj["ticket"]?.jsonPrimitive?.contentOrNull
                        ?: throw T3AuthException("Missing ticket in response.", response.code)
                    return@withContext ticket
                }
                if (response.code == 404) {
                    lastError = T3AuthException("Endpoint $url not found", 404)
                    return@use
                }
                val detail = extractErrorDetail(bodyText) ?: "HTTP ${response.code}"
                throw T3AuthException(
                    "Could not mint WebSocket ticket: $detail",
                    statusCode = response.code,
                    isAuthInvalid = response.code == 401 || response.code == 403,
                )
            }
        }
        throw lastError ?: T3AuthException("Could not mint WebSocket ticket.")
    }

    internal suspend fun threadHistory(
        baseUrl: String,
        accessToken: String,
        tailnetId: String?,
        threadId: String,
        cursor: String,
    ): JsonObject = withContext(Dispatchers.IO) {
        val url = baseUrl.toHttpUrl().newBuilder()
            .addPathSegments("api/orchestration/threads")
            .addPathSegment(threadId)
            .addPathSegment("history")
            .addQueryParameter("cursor", cursor)
            .build()
        val request = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
            .header("x-t3-orchestration-protocol", "2")
            .apply { if (accessToken.isNotBlank()) header("Authorization", "Bearer $accessToken") }
            .build()
        val call = httpClientForUrl(baseUrl, tailnetId).newCall(request)
        call.timeout().timeout(15, TimeUnit.SECONDS)
        call.execute().use { response ->
            check(response.isSuccessful) { "Couldn’t load older messages (HTTP ${response.code})" }
            json.parseToJsonElement(response.body!!.string()).jsonObject
        }
    }

    private data class SessionInfo(val authenticated: Boolean)

    private fun fetchSession(client: OkHttpClient, baseUrl: String, accessToken: String?): SessionInfo {
        val builder = Request.Builder()
            .url("$baseUrl/api/auth/session")
            .get()
            .header("Accept", "application/json")
        if (!accessToken.isNullOrBlank()) {
            builder.header("Authorization", "Bearer $accessToken")
        }
        client.newCall(builder.build()).execute().use { response ->
            if (!response.isSuccessful) return SessionInfo(false)
            val body = response.body?.string().orEmpty()
            val obj = runCatching { json.parseToJsonElement(body).jsonObject }.getOrNull()
            val authenticated = obj?.get("authenticated")?.jsonPrimitive?.booleanOrNull == true
            return SessionInfo(authenticated)
        }
    }

    private fun extractErrorDetail(body: String): String? {
        if (body.isBlank()) return null
        val obj = runCatching { json.parseToJsonElement(body).jsonObject }.getOrNull() ?: return body.take(160)
        return obj["message"]?.jsonPrimitive?.contentOrNull
            ?: obj["reason"]?.jsonPrimitive?.contentOrNull
            ?: obj["error"]?.jsonPrimitive?.contentOrNull
            ?: obj["code"]?.jsonPrimitive?.contentOrNull
    }
}
