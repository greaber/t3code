package codes.t3.android.protocol

import codes.t3.android.audio.WavClip
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

internal data class AudioModel(val instanceId: String, val model: String)

internal fun List<ProviderOption>.audioModels() = asSequence()
    .filter { it.driver == "codex" && (it.state == "ready" || it.state == "warning") }
    .flatMap { provider ->
        provider.models.asSequence().filter { it.supportsAudioInput }.map { AudioModel(provider.instanceId, it.slug) }
    }

internal fun List<ProviderOption>.audioModel(instanceId: String?, model: String?) =
    audioModels().firstOrNull { it.instanceId == instanceId && it.model == model }

internal class AudioPrompt(
    private val envId: String,
    private val destination: String,
    val model: AudioModel,
    val clip: WavClip,
) {
    val metadata = buildJsonObject {
        put("type", "file")
        put("name", "recording.wav")
        put("mimeType", "audio/wav")
        put("sizeBytes", clip.sizeBytes)
    }
    private var staged: JsonObject? = null
    private var lastMessage: JsonObject? = null
    var onDiscard: (() -> Unit)? = null

    suspend fun stage(envId: String, destination: String, upload: suspend () -> String): JsonObject {
        require(this.envId == envId && this.destination == destination)
        staged?.let { return it }
        val id = upload()
        return JsonObject(metadata + ("id" to JsonPrimitive(id))).also { staged = it }
    }

    fun commandFailed(failure: RpcFailureException, deletePending: () -> Unit) {
        // An interrupt or defect can arrive after acceptance. Only a typed failure rules out delivery.
        if (failure.tag == "defect") return
        val causes = when (val cause = failure.rawCause) {
            is JsonArray -> cause
            is JsonObject -> listOf(cause)
            else -> return
        }
        if (causes.isEmpty() || causes.any { (it as? JsonObject)?.get("_tag") != JsonPrimitive("Fail") }) return
        lastMessage = null
        onDiscard = deletePending
    }

    fun message(text: String, optionsJson: String?): JsonObject {
        val selection = buildJsonObject {
            put("instanceId", model.instanceId)
            put("model", model.model)
            if (optionsJson != null) put("options", T3AuthClient.DefaultJson.parseToJsonElement(optionsJson))
        }
        // A dropped reply can race a run starting. Retry with the same IDs regardless
        // of the current run. A steer would inherit that run's possibly different model.
        lastMessage?.let {
            if (it["text"] == JsonPrimitive(text) && it["modelSelection"] == selection) return it
        }
        return T3Commands.messageDispatch(
            commandId = T3Commands.newCommandId(),
            threadId = destination,
            messageId = T3Commands.newMessageId(),
            text = text,
            dispatchMode = "queue_after_active",
            modelSelectionJson = selection.toString(),
            audio = checkNotNull(staged),
        ).also { lastMessage = it }
    }
}

internal suspend fun uploadRecording(
    client: OkHttpClient,
    baseUrl: String,
    ticket: JsonObject,
    clip: WavClip,
): String {
    val id = ticket["attachmentId"]?.jsonPrimitive?.contentOrNull.orEmpty()
    val path = ticket["relativeUrl"]?.jsonPrimitive?.contentOrNull.orEmpty()
    require(id.matches(Regex("pending-[a-zA-Z0-9_-]{1,120}")) &&
        path.length <= 4096 && path.matches(Regex("""/api/attachments/upload/(?!\.{1,2}$)[\w.-]+"""))
    ) { "Invalid recording upload ticket" }
    // The RPC-signed path authorizes this POST. Keep the t3-link /nodes/<id>
    // prefix, never forward a bearer token, and never redirect microphone data.
    val url = baseUrl.toHttpUrl().newBuilder().addPathSegments(path.removePrefix("/")).build()
    val request = Request.Builder().url(url)
        .post(clip.bytes.toRequestBody("audio/wav".toMediaType(), 0, clip.sizeBytes))
        .build()
    val call = client.newBuilder().followRedirects(false).callTimeout(90, TimeUnit.SECONDS)
        .build().newCall(request)
    return suspendCancellableCoroutine { result ->
        result.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                result.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                response.use {
                    if (it.code == 204) result.resume(id)
                    else result.resumeWithException(IOException("Audio upload failed (HTTP ${it.code})"))
                }
            }
        })
    }
}
