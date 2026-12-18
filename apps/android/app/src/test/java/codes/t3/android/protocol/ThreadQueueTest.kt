package codes.t3.android.protocol

import codes.t3.android.data.mergeMessage
import codes.t3.android.sync.reconcilePrompt
import codes.t3.android.sync.toEntity
import codes.t3.android.ui.thread.TimelineDisplayEntry
import codes.t3.android.ui.thread.groupTimelineItems
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test

class ThreadQueueTest {
    private fun obj(text: String) = T3AuthClient.DefaultJson.parseToJsonElement(text).jsonObject

    private fun snapshot(first: String, second: String, turns: String = "") = requireNotNull(
        T3ProtocolParser.parseThreadProjection(
            obj(
                """
                {
                  "thread":{"id":"thread"},
                  "runs":[
                    {"id":"a","ordinal":1,"userMessageId":"one","status":"$first"},
                    {"id":"b","ordinal":2,"userMessageId":"two","status":"$second"}
                  ],
                  "messages":[
                    {"id":"one","runId":"a","role":"user","text":"Start"},
                    {"id":"two","runId":"b","role":"user","text":"Next"}
                  ],
                  "visibleTurnItems":[
                    {"item":{"id":"first","type":"user_message","runId":"a","messageId":"one","ordinal":100}}
                    $turns
                  ]
                }
                """,
            ),
            1,
        ),
    )

    @Test
    fun queuedAndCancelledFollowUpsNeverTakeTheRunningTarget() {
        for (status in listOf("queued", "cancelled")) {
            val projected = snapshot("running", status)
            assertEquals("a", projected.activeRunId)
            assertEquals("running", projected.status)
            val shell = T3ProtocolParser.parseThreadShell(
                obj("""{"id":"thread","status":"$status","activeRunId":"a","activityRunStatus":"running"}"""),
            )!!
            assertEquals(projected.status, shell.status)
        }
        assertEquals(null, snapshot("completed", "cancelled").activeRunId)
        assertEquals(null, snapshot("completed", "queued").activeRunId)
    }

    @Test
    fun liveRunTransitionsMatchFreshSnapshotsBetweenUpdates() {
        val running = ParsedRun("a", "running", "one", 1, 1, true)
        val queued = ParsedRun("b", "queued", "two", 2, 1, false)
        for (reconnect in listOf(false, true)) {
            var runtime = ThreadRuntime("idle", null)
            fun apply(run: ParsedRun, expected: ThreadRuntime, snapshot: ParsedThreadProjection? = null) {
                runtime = runtime.after(run) { run.status == "queued" }
                assertEquals(expected, runtime)
                if (reconnect && snapshot != null) {
                    runtime = ThreadRuntime(snapshot.status!!, snapshot.activeRunId)
                    assertEquals(expected, runtime)
                }
            }
            val active = ThreadRuntime("running", "a")
            apply(running, active)
            apply(queued, active, snapshot("running", "queued"))
            apply(queued.copy(status = "cancelled"), active, snapshot("running", "cancelled"))
            apply(running.copy(status = "completed"), ThreadRuntime("completed", null), snapshot("completed", "cancelled"))
        }
        val pending = ThreadRuntime("running", "a").after(running.copy(status = "completed")) { true }
        assertEquals(ThreadRuntime("queued", null), pending)
        assertEquals("b", pending.after(queued.copy(status = "running")) { false }.steerTargetRunId)
    }

    @Test
    fun steeringRequiresARunningTargetAndStopAppliesToTheWholeThread() {
        for (state in listOf("starting", "waiting", "preparing", "queued", "completed")) {
            assertEquals(null, ThreadRuntime(state, "a").steerTargetRunId)
        }
        assertEquals(null, ThreadRuntime("running", null).steerTargetRunId)
        assertEquals("a", ThreadRuntime("running", "a").steerTargetRunId)
        val stop = T3Commands.threadStop("thread")
        assertEquals("thread.stop", stop["type"]?.jsonPrimitive?.content)
        assertEquals(null, stop["runId"])
    }

    @Test
    fun liveQueuedAudioAndTextMergeInEitherOrderAndCancelOnlyTheirOwnUndeliveredPrompt() {
        val queued = ParsedRun("b", "queued", "two", 2, 1, false)
        val cancelled = queued.copy(status = "cancelled")
        val placeholder = queued.reconcilePrompt("env", "thread", null)!!
        assertEquals(emptyList<TimelineDisplayEntry>(), groupTimelineItems(listOf(placeholder)).entries)
        val turn = snapshot("running", "queued").items.first().toEntity("env", "thread")
        for (content in listOf(
            """"text":"Next"""",
            """"text":"","attachments":[{"type":"file","name":"prompt.wav"}]""",
        )) {
            val msg = obj("""{"id":"two","runId":"b","role":"user",$content}""")
            val fallback = T3ProtocolParser.parseMessageAsTurnItem(msg, 101)!!.toEntity("env", "thread")
            val row = fallback.mergeMessage(placeholder, isFallback = true)
            assertEquals(queued.reconcilePrompt("env", "thread", fallback), row)
            val edited = fallback.copy(text = "Edited", updatedAt = 2).mergeMessage(row, isFallback = true)
            assertEquals(row.copy(text = "Edited", updatedAt = 2), edited)
            assertEquals(edited, fallback.mergeMessage(edited, isFallback = true))
            val timeline = groupTimelineItems(listOf(row, turn))
            assertEquals(listOf("msg:one", "msg:two"), timeline.entries.map { it.key })
            assertEquals(null, cancelled.reconcilePrompt("env", "thread", row))
            val promoted = fallback.copy(status = "completed", ordinal = 200, text = "")
            val delivered = promoted.mergeMessage(row, isFallback = false)
            assertEquals(fallback.copy(status = "completed", ordinal = 200), delivered)
            assertEquals(delivered, cancelled.reconcilePrompt("env", "thread", delivered))
            val steered = delivered.copy(detailJson = "a")
            assertEquals(steered, cancelled.reconcilePrompt("env", "thread", steered))
            val redirected = fallback.copy(detailJson = "a").mergeMessage(row, isFallback = true)
            assertEquals(redirected, cancelled.reconcilePrompt("env", "thread", redirected))
            assertEquals(null, redirected.status)
        }
    }

    @Test
    fun queuedTextSurvivesReconnectThenYieldsToTheTurnOrDisappearsOnCancellation() {
        val queued = snapshot("running", "queued")
        assertEquals(listOf("Start", "Next"), queued.items.map { it.text })
        assertEquals("queued", queued.items.last().status)
        val started = snapshot(
            "completed", "running",
            """,{"item":{"id":"second","type":"user_message","runId":"b","messageId":"two","ordinal":200}}""",
        )
        assertEquals(listOf("Start", "Next"), started.items.map { it.text })
        assertEquals(queued.items.last().itemId, started.items.last().itemId)
        assertEquals(200, started.items.last().ordinal)
        assertEquals(listOf("Start"), snapshot("running", "cancelled").items.map { it.text })
        val retained = """,{"item":{"id":"requeued","type":"user_message","runId":"b","messageId":"two",
            "inputIntent":"queued_turn","status":"pending","ordinal":80}}"""
        assertEquals(queued.items, snapshot("running", "queued", retained).items)
        assertEquals(listOf("Start"), snapshot("running", "cancelled", retained).items.map { it.text })
    }

    @Test
    fun queuedAudioUsesDeliveryOrderAndOnlyIncludesTheMatchingUserMessage() {
        fun projection(status: String) = obj(
            """
            {
              "thread":{"id":"thread"},
              "runs":[
                {"id":"a","status":"$status","userMessageId":"one","queuePosition":2},
                {"id":"b","status":"$status","userMessageId":"two","queuePosition":1},
                {"id":"c","status":"$status","userMessageId":"three"},
                {"id":"d","status":"$status","userMessageId":"four"}
              ],
              "messages":[
                {"id":"one","role":"user","runId":"a","text":"Next"},
                {"id":"two","role":"user","runId":"b","text":"","attachments":[
                  {"type":"file","name":"prompt.wav","mimeType":"audio/wav"}
                ]},
                {"id":"three","role":"user","runId":"z","text":"Wrong run"},
                {"id":"four","role":"user","runId":"d","text":"Internal","notification":{}},
                {"id":"unrelated","role":"user","runId":"a","text":"Unrelated"}
              ],
              "turnItems":[{"id":"other","type":"assistant_message","text":"Earlier","ordinal":9}]
            }
            """,
        )
        val rows = T3ProtocolParser.parseThreadProjection(projection("queued"), 2)!!.items
        assertEquals(listOf("other", "msg:two", "msg:one"), rows.map { it.itemId })
        assertEquals("Audio · prompt.wav", rows[1].title)
        assertEquals("", rows[1].text)
        val cancelled = T3ProtocolParser.parseThreadProjection(projection("cancelled"), 3)!!.items
        assertEquals(listOf("other"), cancelled.map { it.itemId })
    }
}
