package codes.t3.android.protocol

import codes.t3.android.audio.WavClip
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AudioPromptTest {
    private val json = T3AuthClient.DefaultJson
    private val model = AudioModel("work", "gpt-6.3-astra")

    @Test
    fun requiresAnExplicitCapabilityOnTheChosenCodexInstanceAndModel() {
        val config = json.parseToJsonElement(
            """{"providers":[
                {"driver":"codex","instanceId":"work","models":[
                    {"slug":"gpt-6.3-astra","supportsAudioInput":true},
                    {"slug":"other","supportsAudioInput":false}
                ]},
                {"driver":"codex","instanceId":"older","models":[{"slug":"gpt-6.3-astra"}]},
                {"driver":"codex","instanceId":"disabled","status":"disabled","models":[
                    {"slug":"gpt-6.3-astra","supportsAudioInput":true}
                ]},
                {"driver":"other","instanceId":"alternate","models":[
                    {"slug":"gpt-6.3-astra","supportsAudioInput":true}
                ]}
            ]}""",
        ).jsonObject
        val codec = ListSerializer(ProviderOption.serializer())
        val cache = json.encodeToString(codec, T3ProtocolParser.parseProvidersFromConfig(config))
        val providers = json.decodeFromString(codec, cache)
        assertEquals(model, providers.audioModel("work", model.model))
        assertEquals(null, providers.audioModel("work", "other"))
        for (instance in listOf("older", "alternate", "disabled", "missing", null)) {
            assertEquals(null, providers.audioModel(instance, model.model))
        }
    }

    private suspend fun shortClip(): WavClip {
        var done = false
        return WavClip.capture({ done }, {}) { samples, _ ->
            samples[0] = 0x1234
            samples[1] = -2
            done = true
            2
        }
    }

    @Test
    fun producesLittleEndianMonoPcmAt16kAndStopsAtFiveMinutes() = runTest {
        val clip = shortClip()
        val expected = Buffer().writeUtf8("RIFF").writeIntLe(40).writeUtf8("WAVEfmt ").writeIntLe(16)
            .writeShortLe(1).writeShortLe(1).writeIntLe(16_000).writeIntLe(32_000)
            .writeShortLe(2).writeShortLe(16).writeUtf8("data").writeIntLe(4)
            .writeShortLe(0x1234).writeShortLe(-2)
        assertArrayEquals(expected.readByteArray(), clip.bytes.copyOf(clip.sizeBytes))
        assertEquals(clip.sizeBytes, clip.bytes.size)
        val elapsed = mutableListOf<Int>()
        val full = WavClip.capture({ false }, { elapsed.add(it) }) { _, count -> count }
        assertEquals((1..300).toList(), elapsed)
        assertEquals(9_600_044, full.sizeBytes)
        val header = ByteBuffer.wrap(full.bytes).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(full.sizeBytes - 8, header.getInt(4))
        assertEquals(full.sizeBytes - 44, header.getInt(40))
    }

    @Test
    fun emptyOrFailedCapturesNeverBecomeAttachments() = runTest {
        for (result in listOf(0, -3)) {
            val failure = runCatching { WavClip.capture({ false }, {}) { _, _ -> result } }
            assertTrue(failure.exceptionOrNull() is IllegalStateException)
        }
    }

    @Test
    fun keepsAudioAlreadyRecordedWhenTheMicrophoneFailsOrStalls() = runTest {
        for (result in listOf(0, -3)) {
            var first = true
            val clip = WavClip.capture({ false }, {}) { samples, _ ->
                if (first) {
                    first = false
                    samples[0] = 123
                    1
                } else result
            }
            assertEquals(46, clip.sizeBytes)
            assertEquals(123, clip.bytes[44].toInt())
        }
    }

    @Test
    fun explicitRejectionAllowsANewCommandWithTheSameRecording() = runTest {
        val prompt = AudioPrompt("env", "thread", model, shortClip())
        val file = prompt.stage("env", "thread") { "recording" }
        val original = prompt.message("", null)
        assertEquals(original, prompt.message("", null))
        val cause = json.parseToJsonElement("""[{"_tag":"Fail","error":{"message":"Rejected"}}]""")
        prompt.commandFailed(RpcFailureException("1", "Rejected", cause)) {}
        val retry = prompt.message("", null)
        assertNotEquals(original["commandId"], retry["commandId"])
        assertNotEquals(original["messageId"], retry["messageId"])
        assertEquals(file, retry.getValue("attachments").jsonArray.single())
    }

    @Test
    fun interruptedOrUnconfirmedDispatchKeepsTheOriginalIdsAndUpload() = runTest {
        val prompt = AudioPrompt("env", "thread", model, shortClip())
        prompt.stage("env", "thread") { "recording" }
        val original = prompt.message("", null)
        for (cause in listOf(
            """[{"_tag":"Interrupt","fiberId":null}]""",
            """[{"_tag":"Die","defect":{}}]""",
            """[{"_tag":"Fail"},{"_tag":"Interrupt"}]""",
            "[]",
        )) {
            prompt.commandFailed(RpcFailureException("1", "Unknown", json.parseToJsonElement(cause))) {}
            assertEquals(original, prompt.message("", null))
            assertEquals(null, prompt.onDiscard)
        }
    }

    @Test
    fun recognizesWavByNameWhenTheDesktopReportsAGenericMimeType() {
        val row = json.parseToJsonElement(
            """{"id":"message","role":"user","type":"user_message","text":"","attachments":[
                {"type":"file","mimeType":"application/octet-stream","name":"memo.WAV","sizeBytes":48,"id":"file"}
            ]}""",
        ).jsonObject
        assertEquals("Audio · memo.WAV", T3ProtocolParser.parseTurnItem(row, 0)!!.title)
        assertEquals("Audio · memo.WAV", T3ProtocolParser.parseMessageAsTurnItem(row, 0)!!.title)
    }

    private fun ticket(path: String) = buildJsonObject {
        put("attachmentId", "pending-recording-wav")
        put("relativeUrl", path)
    }

    @Test
    fun postsOnlyCapturedBytesToTheSignedPathOnDirectAndMeshRoutes() = runTest {
        val clip = shortClip()
        val path = "/api/attachments/upload/token.sig"
        val routes = listOf(
            "https://direct.test/" to "https://direct.test$path",
            T3LinkNative.resolveBaseUrl("t3link://work", "http://127.0.0.1:9876/")!! to
                "http://127.0.0.1:9876/nodes/work$path",
        )
        for ((base, expectedUrl) in routes) {
            val client = OkHttpClient.Builder().addInterceptor { chain ->
                val request = chain.request()
                assertEquals(expectedUrl, request.url.toString())
                assertEquals("POST", request.method)
                assertEquals(null, request.header("Authorization"))
                val body = request.body!!
                assertEquals("audio/wav", body.contentType().toString())
                assertEquals(clip.sizeBytes.toLong(), body.contentLength())
                val bytes = Buffer().also(body::writeTo)
                assertArrayEquals(clip.bytes.copyOf(clip.sizeBytes), bytes.readByteArray())
                Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                    .message("No Content").code(204).body("".toResponseBody()).build()
            }.build()
            assertEquals("pending-recording-wav", uploadRecording(client, base, ticket(path), clip))
        }
        for (bad in listOf("https://elsewhere.test$path", "//elsewhere.test$path", "/api/attachments/upload/..")) {
            val result = runCatching { uploadRecording(OkHttpClient(), "https://direct.test", ticket(bad), clip) }
            assertTrue(result.exceptionOrNull() is IllegalArgumentException)
        }
    }

    @Test
    fun retriesFailedUploadsAndReusesTheStagedFileAndIdsAfterALostReply() = runTest {
        val prompt = AudioPrompt("env", "thread-a", model, shortClip())
        val upload = json.parseToJsonElement(
            """{"type":"file","name":"recording.wav","mimeType":"audio/wav","sizeBytes":48}""",
        ).jsonObject
        assertEquals(upload, prompt.metadata)
        assertTrue(runCatching { prompt.stage("env", "thread-a") { throw IOException() } }.isFailure)
        val file = prompt.stage("env", "thread-a") { "pending-recording-wav" }
        assertEquals(JsonObject(upload + ("id" to JsonPrimitive("pending-recording-wav"))), file)
        assertEquals(file, prompt.stage("env", "thread-a") { error("Must reuse uploaded recording") })
        for ((env, thread) in listOf("env" to "thread-b", "other" to "thread-a")) {
            val leak = runCatching { prompt.stage(env, thread) { error("No upload expected") } }
            assertTrue(leak.exceptionOrNull() is IllegalArgumentException)
        }

        val draft = ThreadLaunchDraft(
            "env", "project", model.instanceId, model.model, null, "full-access", null, "", file,
        )
        val attempt = ThreadLaunchAttempt()
        val launch = attempt.prepare(draft)
        assertTrue(launch.getValue("threadId").jsonPrimitive.content.isNotBlank())
        val initial = launch.getValue("initialMessage").jsonObject
        assertEquals(JsonPrimitive(""), initial["text"])
        assertEquals(file, initial.getValue("attachments").jsonArray.single())
        assertEquals(launch, attempt.prepare(draft))
        val noRecording = attempt.prepare(draft.copy(audio = null))
        assertFalse(noRecording.containsKey("initialMessage"))
        assertNotEquals(launch["commandId"], noRecording["commandId"])

        val options = """[{"id":"reasoningEffort","value":"xhigh"}]"""
        val message = prompt.message("Listen", options)
        assertEquals(JsonPrimitive("thread-a"), message["threadId"])
        assertEquals(JsonPrimitive("Listen"), message["text"])
        assertEquals(file, message.getValue("attachments").jsonArray.single())
        val selection = message.getValue("modelSelection").jsonObject
        assertEquals(JsonPrimitive(model.model), selection["model"])
        assertEquals(JsonPrimitive(model.instanceId), selection["instanceId"])
        assertEquals(json.parseToJsonElement(options), selection["options"])
        assertEquals(JsonPrimitive("queue_after_active"), message.getValue("dispatchMode").jsonObject["type"])
        assertEquals(message, prompt.message("Listen", options))
        val edited = prompt.message("", options)
        assertNotEquals(message["commandId"], edited["commandId"])
        assertNotEquals(message["messageId"], edited["messageId"])
        assertEquals(file, edited.getValue("attachments").jsonArray.single())
    }

    @Test
    fun audioOnlyHistoryAndLiveMessagesHaveALabelWithoutChangingTheirText() {
        val row = json.parseToJsonElement(
            """{"id":"message","role":"user","type":"user_message","text":"","attachments":[
                {"type":"file","mimeType":"audio/wav","name":"recording.wav","sizeBytes":48,"id":"file"}
            ],"recordingTranscripts":[{"attachmentId":"file","text":"Read me."}]}""",
        ).jsonObject
        val live = T3ProtocolParser.parseMessageAsTurnItem(row, 0)!!
        val history = T3ProtocolParser.parseTurnItem(row, 0)!!
        assertEquals("", live.text)
        assertEquals("", history.text)
        assertEquals("Audio · recording.wav", live.title)
        assertEquals(live.title, history.title)
        assertEquals(listOf(RecordingTranscript("file", null, "Read me.")), history.recordingTranscripts)
        assertEquals(null, live.recordingTranscripts)
    }

    @Test
    fun onlyLabelsTheRecordingThatWasTranscribed() {
        val row = json.parseToJsonElement(
            """{"id":"message","type":"user_message","text":"","attachments":[
                {"type":"file","name":"clip.mp3","mimeType":"Audio/mpeg","id":"first"},
                {"type":"file","name":"recording-2.wav","id":"second"}
            ],"recordingTranscripts":[
                {"attachmentId":"second","text":"Second clip."},
                {"attachmentId":"removed","text":"Old clip."}
            ]}""",
        ).jsonObject
        val history = T3ProtocolParser.parseTurnItem(row, 0)!!
        assertEquals("Audio · 2 files", history.title)
        assertEquals(
            listOf(RecordingTranscript("second", "2. recording-2.wav", "Second clip.")),
            history.recordingTranscripts,
        )
    }
}
