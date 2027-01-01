package codes.t3.android.sync

import codes.t3.android.data.OutboxDao
import codes.t3.android.data.OutboxEntity
import codes.t3.android.data.QueuedAnswer
import codes.t3.android.protocol.RpcFailureException
import codes.t3.android.protocol.UserQuestion
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class TextOutboxTest {
    private val first = OutboxEntity("one", "env", "thread", "msg:one", "First", "steer_active", "run", null)
    private val second = first.copy(commandId = "two", messageId = "msg:two", text = "Second")
    private val accepted = Json.parseToJsonElement("""{"sequence":42}""")
    private val queued = Json.parseToJsonElement(
        """{"sequence":0,"queued":true,"commandId":"one","queuedForNode":"mac","status":"queued_offline"}""",
    )
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private val rows = MemoryOutbox(first, second)
    private val JsonObject.commandId get() = getValue("commandId").jsonPrimitive.content

    private fun TestScope.start(
        probe: suspend () -> Unit = {},
        checkQuestion: suspend (OutboxEntity) -> QuestionState = { error("Unexpected question") },
        dispatch: suspend (JsonObject) -> JsonElement,
    ) = backgroundScope.launch {
        wake.trySend(Unit)
        runTextOutbox("env", rows, wake, probe, checkQuestion,
            { item, _ -> rows.deleteSent(item.commandId) }, dispatch)
    }

    private val answer = QueuedAnswer("req", 4, listOf(UserQuestion("q", "", "Choose")),
        Json.parseToJsonElement("""{"q":"Yes"}""").jsonObject, messageMode = false)

    @Test
    fun cancellationWinsWhileThePhoneIsCheckingTheDestinationOrQuestion() = runTest {
        rows.upsert(second.copy(answer = answer))
        val reachable = CompletableDeferred<Unit>()
        val checked = CompletableDeferred<QuestionState>()
        val sent = mutableListOf<String>()
        start(probe = { reachable.await() }, checkQuestion = { checked.await() }) {
            sent.add(it.commandId)
            accepted
        }
        testScheduler.runCurrent()
        assertEquals(1, rows.discard("one", "pending"))
        reachable.complete(Unit)
        testScheduler.runCurrent()
        assertEquals(1, rows.discard("two", "pending"))
        checked.complete(QuestionState.Current)
        testScheduler.runCurrent()
        assertTrue(sent.isEmpty())
    }

    @Test
    fun aStalledAnswerDoesNotBlockAnotherConversationOrAllowSameThreadOvertaking() = runTest {
        rows.upsert(first.copy(answer = answer))
        val stopped = CompletableDeferred<Unit>()
        val sent = mutableListOf<String>()
        start(checkQuestion = {
            try {
                awaitCancellation()
            } finally {
                stopped.complete(Unit)
            }
        }) {
            sent.add(it.commandId)
            accepted
        }
        testScheduler.runCurrent()
        rows.upsert(first.copy(commandId = "other", threadId = "another", messageId = "third"))
        wake.send(Unit)
        testScheduler.runCurrent()
        assertEquals(listOf("other"), sent)
        assertEquals(1, rows.discard("one", "pending"))
        testScheduler.runCurrent()
        assertTrue(stopped.isCompleted)
        assertEquals(listOf("other", "two"), sent)
    }

    @Test
    fun staleQuestionIsNeverSubmittedAndTheNextMessageCanStillGoThrough() = runTest {
        rows.upsert(first.copy(answer = answer))
        var state: QuestionState = QuestionState.Unknown
        val sent = mutableListOf<String>()
        start(checkQuestion = { state }) {
            sent.add(it.commandId)
            accepted
        }
        testScheduler.runCurrent()
        assertEquals("pending", rows.entries.getValue("one").status)
        assertTrue(sent.isEmpty())
        state = QuestionState.Changed
        wake.send(Unit)
        assertEquals("two", rows.removed.receive())
        assertEquals(listOf("two"), sent)
        assertEquals("refused", rows.entries.getValue("one").status)
    }

    @Test
    fun aMessageSentInsteadOfAnsweringNamesTheQuestionUntilItBecomesAFollowUp() = runTest {
        rows.upsert(first.copy(insteadOfAnswering = "req"))
        val sent = mutableListOf<JsonObject>()
        start { sent.add(it); accepted }
        assertEquals("one", rows.removed.receive())
        assertEquals("two", rows.removed.receive())
        assertEquals(listOf("req", null), sent.map { it["insteadOfAnswering"]?.jsonPrimitive?.content })
        val refused = first.copy(insteadOfAnswering = "req", status = "refused")
        assertEquals("req", refused.retry("run", asFollowUp = false).insteadOfAnswering)
        assertEquals(null, refused.retry(null, asFollowUp = true).insteadOfAnswering)
    }

    @Test
    fun anAnswerKeepsItsCommandAndQuestionIdsAndRechecksBeforeRetry() = runTest {
        rows.upsert(first.copy(answer = answer))
        val sent = mutableListOf<JsonObject>()
        var checks = 0
        start(checkQuestion = { checks++; QuestionState.Current }) {
            sent.add(it)
            if (sent.size == 1) error("Lost reply")
            accepted
        }
        assertEquals("one", rows.removed.receive())
        assertEquals(2, checks)
        assertEquals(sent[0], sent[1])
        assertEquals("runtime-request.respond", sent[0].getValue("type").jsonPrimitive.content)
        assertEquals("req", sent[0].getValue("requestId").jsonPrimitive.content)
        assertEquals(answer.answers, sent[0]["answers"])
        assertEquals("one", sent[0].commandId)
    }

    @Test
    fun onlyACompleteLiveSnapshotOfTheSameQuestionAuthorizesAnAnswer() {
        val json = """{"snapshotSequence":5,"historyCursor":null,"hasMoreHistory":false,"projection":{
            "thread":{"id":"thread"},"runtimeRequests":[{"id":"req","kind":"user_input","status":"pending"}],
            "turnItems":[{"item":{"requestId":"req","questions":[{"id":"q","question":"Choose"}]}}]}}"""
        fun check(raw: String) = answer.checkQuestion("thread", Json.parseToJsonElement(raw).jsonObject)
        assertEquals(QuestionState.Current, check(json))
        assertEquals(QuestionState.Changed, check(json.replace("5", "3")))
        assertEquals(QuestionState.Unknown, check(json.replace("\"thread\"}", "\"elsewhere\"}")))
        assertEquals(QuestionState.Unknown, check(json.replace("\"kind\"", "\"cached\":true,\"kind\"")))
        assertEquals(QuestionState.Unknown, check(json.replace("\"thread\":", "\"offline\":true,\"thread\":")))
        assertEquals(QuestionState.Changed, check(json.replace("pending", "resolved")))
        assertEquals(QuestionState.Changed, check(json.replace("Choose", "Changed")))
        assertEquals(QuestionState.Changed, check(json.replace("\"req\"", "\"replacement\"")))
        assertEquals(QuestionState.Changed, check(json.replace("\"kind\"",
            """"responseCapability":{"type":"message"},"kind"""")))
        val answered = json.replace("pending", "resolved").replace("\"questions\"",
            """"status":"completed","questionAnswer":{"requestId":"req","answers":{"q":"Yes"}},"questions"""")
        assertEquals(QuestionState.Answered(5), check(answered))
        assertEquals(QuestionState.Changed, check(answered.replace("Yes", "No")))
    }

    @Test
    fun aLostReceiptCanBeConfirmedFromTheAnswerWithoutResendingIt() = runTest {
        rows.upsert(first.copy(answer = answer))
        var attempts = 0
        start(checkQuestion = {
            if (attempts == 0) QuestionState.Current else QuestionState.Answered(42)
        }) {
            if (it.commandId == "one") {
                attempts++
                error("Lost reply")
            }
            accepted
        }
        assertEquals("one", rows.removed.receive())
        assertEquals("two", rows.removed.receive())
        assertEquals(1, attempts)
    }

    @Test
    fun backendUnavailableBeforeHandoffKeepsTheMessageCancellable() = runTest {
        for (tag in listOf("NodeAsleep", "LocalBackendUnavailable")) {
            rows.upsert(first)
            val job = start {
                val cause = Json.parseToJsonElement("""[{"_tag":"Fail","error":{"_tag":"$tag"}}]""")
                throw RpcFailureException("1", "Unavailable", cause)
            }
            testScheduler.runCurrent()
            assertEquals(1, rows.discard("one", "pending"))
            job.cancelAndJoin()
        }
    }

    @Test
    fun onlyAConfirmedMatchingDeliveryCanCloseTheComposerOrRequest() {
        assertTrue(accepted.confirmsCommand("one"))
        for (invalid in listOf(
            queued,
            Json.parseToJsonElement("""{"sequence":42,"commandId":"two"}"""),
            Json.parseToJsonElement("""{"sequence":42,"cached":true}"""),
            Json.parseToJsonElement("""{"sequence":42,"offline":true}"""),
            Json.parseToJsonElement("""{"sequence":"42"}"""),
            Json.parseToJsonElement("""{}"""),
        )) {
            assertFalse(invalid.confirmsCommand("one"))
        }
    }

    @Test
    fun aDiscardThatBeatsTheClaimWinsEvenAfterTheBatchWasRead() = runTest {
        val started = CompletableDeferred<Unit>()
        val reply = CompletableDeferred<JsonElement>()
        val sent = mutableListOf<String>()
        start { command ->
            sent.add(command.commandId)
            started.complete(Unit)
            reply.await()
        }
        started.await()
        assertEquals(0, rows.discard("one", "pending"))
        assertEquals(1, rows.discard("two", "pending"))
        reply.complete(accepted)
        rows.removed.receive()
        testScheduler.runCurrent()
        assertEquals(listOf("one"), sent)
    }

    @Test
    fun aLostReplyBeforeOrAfterCommitKeepsIdsAndOrderOnTheSameConnection() = runTest {
        for (committed in listOf(false, true)) {
            rows.upsert(first)
            rows.upsert(second)
            val sent = mutableListOf<JsonObject>()
            val server = linkedSetOf<String>()
            val worker = start { command ->
                sent.add(command)
                if (sent.size == 1) {
                    if (committed) server.add(command.commandId)
                    withTimeout(25_000L) { awaitCancellation() }
                }
                server.add(command.commandId)
                accepted
            }
            assertEquals("one", rows.removed.receive())
            assertEquals("two", rows.removed.receive())
            assertEquals(listOf("one", "one", "two"), sent.map { it.commandId })
            assertEquals(sent[0], sent[1])
            assertEquals(listOf("one", "two"), server.toList())
            worker.cancelAndJoin()
        }
    }

    @Test
    fun aProxyReceiptSurvivesProcessDeathWhetherOrNotTheHubAlreadyReplayedIt() = runTest {
        for (hubHasCopy in listOf(false, true)) {
            rows.upsert(first)
            rows.upsert(second)
            val sent = mutableListOf<JsonObject>()
            val server = linkedSetOf<String>()
            val offline = start {
                sent.add(it)
                queued
            }
            testScheduler.runCurrent()
            assertEquals("queued", rows.entries["one"]?.status)
            assertEquals("pending", rows.entries["two"]?.status)
            assertEquals(0, rows.discard("one", "pending"))
            offline.cancelAndJoin()
            var awake = false
            val resumed = start(probe = { check(awake) }) {
                sent.add(it)
                server.add(it.commandId)
                accepted
            }
            testScheduler.runCurrent()
            assertEquals(1, sent.size)
            if (hubHasCopy) server.add("one")
            awake = true
            assertEquals("one", rows.removed.receive())
            assertEquals("two", rows.removed.receive())
            assertEquals(sent[0], sent[1])
            assertEquals(listOf("one", "two"), server.toList())
            resumed.cancelAndJoin()
        }
    }

    @Test
    fun aMatchedEchoReleasesTheNextMessageWithoutReplayingEvenAfterCancellation() = runTest {
        rows.upsert(first.copy(status = "sending"))
        val entered = CompletableDeferred<Unit>()
        val worker = start {
            entered.complete(Unit)
            awaitCancellation()
        }
        entered.await()
        worker.cancelAndJoin()
        assertEquals("confirming", rows.entries.getValue("one").status)
        assertEquals("pending", rows.entries.getValue("two").status)
        rows.echoes.add(first.messageId)
        val sent = mutableListOf<String>()
        start { command ->
            sent.add(command.commandId)
            accepted
        }
        assertEquals("two", rows.removed.receive())
        assertEquals(listOf("two"), sent)
        assertTrue(rows.entries.isEmpty())
    }

    private fun failure(name: String, id: String = "one") = RpcFailureException(
        "1", "Cannot steer", Json.parseToJsonElement(
            """[{"_tag":"Fail","error":{"_tag":"OrchestrationV2DispatchCommandError",
               "commandType":"message.dispatch","commandId":"$id","cause":{"name":"$name"}}}]""",
        ),
    )

    @Test
    fun snapshotConfirmsACancelledRunEvenWhenItsPromptHasAlreadyDisappeared() {
        val snapshot = Json.parseToJsonElement(
            """{"projection":{
                "messages":[{"role":"user","id":"msg:one"},{"role":"assistant","id":"reply"}],
                "runs":[{"status":"cancelled","userMessageId":"msg:two"}]
            }}""",
        ) as JsonObject
        assertEquals(listOf("msg:one", "msg:two"), snapshot.outboxMessageIds())
    }

    @Test
    fun onlyARecordedRejectionCanReplaceTheCommandAndItsSteerTarget() = runTest {
        var calls = 0
        start {
            when (++calls) {
                1 -> throw failure("OrchestratorDispatchError")
                2 -> throw failure("OrchestratorCommandPreviouslyRejectedError")
                else -> accepted
            }
        }
        assertEquals("two", rows.removed.receive())
        val rejected = rows.entries.getValue("one")
        assertEquals("rejected", rejected.status)
        assertTrue(runCatching { rejected.retry("different", asFollowUp = false) }.isFailure)
        val fresh = rejected.retry("different", asFollowUp = true)
        assertNotEquals(first.commandId, fresh.commandId)
        assertNotEquals(first.messageId, fresh.messageId)
        assertEquals("queue_after_active", fresh.dispatchMode)
        assertEquals(null, fresh.targetRunId)
        assertEquals("run", rejected.retry("run", asFollowUp = false).targetRunId)
        // A suggested draft keeps its id, so a copy another device sent meanwhile still counts as this one.
        val suggested = rejected.copy(messageId = "suggestion:s1:0").retry("different", asFollowUp = true)
        assertEquals("suggestion:s1:0", suggested.messageId)
        assertTrue(suggested.commandId != rejected.commandId)
    }

    @Test
    fun invalidReceiptsKeepTheLocalCopyWhileValidServerSequencesComplete() = runTest {
        rows.upsert(first.copy(commandId = "three", messageId = "msg:three"))
        start { command ->
            when (command.commandId) {
                "one" -> Json.parseToJsonElement("""{"status":"unknown"}""")
                "two" -> Json.parseToJsonElement("""{"commandId":"other","sequence":42}""")
                else -> Json.parseToJsonElement("""{"sequence":0}""")
            }
        }
        assertEquals("three", rows.removed.receive())
        val unknown = rows.entries.getValue("one")
        assertEquals("failed", unknown.status)
        assertEquals("failed", rows.entries.getValue("two").status)
        assertEquals(first.copy(status = "confirming"), unknown.retry(null, asFollowUp = false))
    }

    @Test
    fun aLocalServerRestartRetriesWithTheSameIdsBeforeLaterMessages() = runTest {
        val tags = listOf("LocalBackendDisconnected", "LocalBackendUnavailable", "UpstreamDisconnected")
        val sent = mutableListOf<JsonObject>()
        start { command ->
            val tag = tags.getOrNull(sent.size)
            sent.add(command)
            if (tag != null) {
                val cause = Json.parseToJsonElement("""[{"_tag":"Fail","error":{"_tag":"$tag"}}]""")
                throw RpcFailureException("1", "Restarting", cause)
            }
            accepted
        }
        assertEquals("one", rows.removed.receive())
        assertEquals("two", rows.removed.receive())
        assertEquals(List(4) { sent.first() }, sent.dropLast(1))
        assertEquals("two", sent.last().commandId)
    }

    @Test
    fun unknownFailuresAndUnrecordedModeLimitsKeepTheSameIds() = runTest {
        start { command ->
            if (command.commandId == "one") throw failure("OrchestratorCommandPreviouslyRejectedError", "other")
            throw failure("OrchestratorThreadAboveModeLimitError", "two")
        }
        testScheduler.runCurrent()
        assertEquals("failed", rows.entries.getValue("one").status)
        assertEquals("refused", rows.entries.getValue("two").status)
        for (entry in rows.entries.values) {
            val retry = entry.retry("run", asFollowUp = false)
            assertEquals(entry.commandId, retry.commandId)
            assertEquals(entry.messageId, retry.messageId)
            assertEquals(entry.targetRunId, retry.targetRunId)
        }
    }

    private class MemoryOutbox(vararg initial: OutboxEntity) : OutboxDao {
        val entries = initial.associateByTo(linkedMapOf()) { it.commandId }
        private val snapshots = MutableStateFlow(entries.values.toList())
        val removed = Channel<String>(Channel.UNLIMITED)
        val echoes = mutableSetOf<String>()
        override suspend fun upsert(entry: OutboxEntity) {
            entries[entry.commandId] = entry
            snapshots.value = entries.values.toList()
        }
        override suspend fun getAnswers(envId: String, threadId: String) = entries.values.filter { it.answer != null }
        override suspend fun stopRetrying(commandId: String, status: String) = error("Unexpected stop")
        override suspend fun hasEntries(envId: String, threadId: String) = entries.isNotEmpty()
        override suspend fun getPendingForEnvironment(envId: String) =
            entries.values.filter { it.status in setOf("pending", "confirming", "queued") }
        override suspend fun recoverInterrupted(envId: String?) {
            entries.values.filter { (envId == null || it.environmentId == envId) && it.status == "sending" }
                .forEach { upsert(it.copy(status = "confirming")) }
        }
        override suspend fun deleteConfirmed(envId: String) {
            entries.values.removeAll { it.messageId in echoes }
            snapshots.value = entries.values.toList()
        }
        override suspend fun acknowledge(envId: String, threadId: String, messageIds: List<String>) =
            error("Unexpected projection write")
        override suspend fun claim(commandId: String, status: String): Int {
            val row = entries[commandId]?.takeIf { it.status == status } ?: return 0
            upsert(row.copy(status = "sending"))
            return 1
        }
        override suspend fun finishAttempt(commandId: String, status: String, error: String?) {
            upsert(entries.getValue(commandId).copy(status = status, error = error))
        }
        override suspend fun discard(commandId: String, status: String): Int {
            if (entries[commandId]?.status != status) return 0
            entries.remove(commandId)
            snapshots.value = entries.values.toList()
            return 1
        }
        override suspend fun deleteSent(commandId: String): Int {
            if (entries.remove(commandId) == null) return 0
            snapshots.value = entries.values.toList()
            removed.send(commandId)
            return 1
        }
        override suspend fun deleteByEnvironment(envId: String) = error("Unexpected server removal")
        override fun observeForThread(envId: String, threadId: String): Flow<List<OutboxEntity>> =
            snapshots.map { rows -> rows.filter { it.environmentId == envId && it.threadId == threadId } }
    }
}
