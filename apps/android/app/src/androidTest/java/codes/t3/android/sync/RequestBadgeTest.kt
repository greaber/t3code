package codes.t3.android.sync

import androidx.room.Room
import androidx.test.platform.app.InstrumentationRegistry
import codes.t3.android.data.EnvironmentEntity
import codes.t3.android.data.T3Database
import codes.t3.android.protocol.RpcFailureException
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.ui.home.needsAttention
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RequestBadgeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val db = Room.inMemoryDatabaseBuilder(context, T3Database::class.java).build()
    private val session = EnvironmentSyncSession(
        "env", db, { error("No network") }, T3AuthClient({ _, _ -> error("No network") }),
        T3Notifier(context), { false }, { null to null }, {}, {}, {},
    )
    private val approval = """{"id":"B","kind":"command","status":"pending"}"""
    private val question = """{"id":"A","kind":"user_input","status":"pending"}"""

    @After
    fun close() {
        session.stop()
        db.close()
    }

    private fun json(raw: String) = Json.parseToJsonElement(raw).jsonObject

    private suspend fun pendingIds() = db.pendingRequests().observePendingForThread("env", "thread")
        .first().map { it.requestId }

    private suspend fun home() = db.threads().observeList().first().single()

    private suspend fun shell(summary: String = "null", sequence: Int = 12) = session.applyShellItem(json("""
        {"kind":"thread.updated","sequence":$sequence,"thread":{"id":"thread","pendingRuntimeRequest":$summary}}
    """))

    private suspend fun event(id: String, status: String, sequence: Int) {
        session.handleThreadStreamItem("thread", json("""
            {"kind":"event","sequence":$sequence,"event":{"type":"runtime-request.updated",
             "payload":{"id":"$id","kind":"user_input","status":"$status"}}}
        """))
    }

    private fun snapshot(
        requests: String = "[]",
        fields: String = """"snapshotSequence":22,"historyCursor":null,"hasMoreHistory":false""",
        id: String = "thread",
    ) = json("""{"kind":"snapshot",$fields,"projection":{"thread":{"id":"$id"},"runtimeRequests":$requests}}""")

    private fun family(summary: String = "null", id: String = "thread", sequence: Int = 23) = json("""
        {"snapshotSequence":$sequence,"threads":[{"id":"$id","pendingRuntimeRequest":$summary}]}
    """)

    private suspend fun checkBadge(detail: JsonObject = snapshot(), list: JsonObject = family()) =
        db.refreshRequestBadge("env", "thread", { detail }, { list })

    @Test
    fun eitherSourceShowsTheBadgeAndALateQuestionSurvivesAnAnswer() = runBlocking {
        shell()
        event("A", "pending", 10)
        event("A", "resolved", 15)
        assertFalse(home().hasPendingRequest)
        event("B", "pending", 12)
        assertTrue(home().hasPendingRequest)
        assertEquals("user_input", home().pendingRequestKind)
        assertEquals(listOf("thread"), db.threads().getBadgedThreadIds("env"))
        assertTrue(db.threads().getBadgedThreadIds("other").isEmpty())
    }

    @Test
    fun staleListBadgeClearsOnlyWhenBothLiveReadsAgree() = runBlocking {
        shell(question)
        assertTrue(home().hasPendingRequest)
        checkBadge()
        assertFalse(home().hasPendingRequest)

        shell(question)
        assertFalse("a replay of the retired request must stay closed", home().hasPendingRequest)
        shell("""{"id":"new","kind":"user_input"}""")
        shell()
        assertTrue(home().hasPendingRequest)
        checkBadge(list = family("""{"id":"link","kind":"user_input","userOnly":true}"""))
        assertEquals("link", db.threads().getById("env", "thread")?.pendingRequestId)
        assertTrue(home().hasPendingRequest)
        checkBadge()
        assertFalse(home().hasPendingRequest)
        assertTrue(db.threads().getBadgedThreadIds("env").isEmpty())
    }

    @Test
    fun detailOnlyApprovalSurvivesAListClearAndEmptyMirror() = runBlocking {
        shell()
        session.handleThreadStreamItem("thread", snapshot("[$approval]"))
        shell()
        session.applyShellItem(json("""
            {"kind":"snapshot","snapshot":{"snapshotSequence":29,"threads":[],"projects":[]}}
        """))
        assertEquals("command", home().pendingRequestKind)
        checkBadge(snapshot("[$approval]"))
        assertTrue(home().hasPendingRequest)
        val later = snapshot(fields = """"snapshotSequence":31,"historyCursor":"more"""")
        checkBadge(later, family(sequence = 30))
        assertTrue("a list predating the detail cannot confirm absence", home().hasPendingRequest)
        checkBadge(later, family(sequence = 32))
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun offlineOrIncompleteRepliesCannotClearRequestsOrCancelNotifications() = runBlocking {
        shell()
        event("A", "pending", 10)
        event("A", "resolved", 0)
        assertTrue(home().hasPendingRequest)
        for (fields in listOf(
            """"snapshotSequence":0""",
            """"snapshotSequence":0,"historyCursor":"more"""",
            """"snapshotSequence":20""",
            """"snapshotSequence":20,"historyCursor":null""",
            """"snapshotSequence":20,"historyCursor":null,"hasMoreHistory":true""",
            """"snapshotSequence":20,"historyCursor":"" """,
            """"snapshotSequence":20,"historyCursor":"more","cached":true""",
            """"snapshotSequence":20,"historyCursor":"more","offline":true""",
        )) {
            val detail = snapshot(fields = fields)
            session.handleThreadStreamItem("thread", detail)
            assertTrue(checkBadge(detail).isEmpty())
            assertTrue(fields, home().hasPendingRequest)
        }
        for (list in listOf(
            json("""{"snapshotSequence":22,"threads":[]}"""),
            json("""{"snapshotSequence":22,"cached":true,"threads":[{"id":"thread","pendingRuntimeRequest":null}]}"""),
            json("""{"snapshotSequence":0,"threads":[{"id":"thread","pendingRuntimeRequest":null}]}"""),
            json("""{"snapshotSequence":22,"threads":[{"id":"thread"}]}"""),
            family(id = "other"),
        )) {
            assertTrue(checkBadge(list = list).isEmpty())
            assertTrue(home().hasPendingRequest)
        }
        assertTrue(checkBadge(snapshot(id = "other")).isEmpty())
        assertTrue(home().hasPendingRequest)
    }

    @Test
    fun onlyAnExplicitlyResolvedRequestLosesItsNotification() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        val second = """{"id":"B","kind":"command","status":"pending"}"""
        val closed = checkBadge(snapshot("""[{"id":"A","status":"resolved"},$second]"""), family(second))
        assertEquals(setOf("A"), closed)
        assertEquals("B", db.pendingRequests().observePendingForThread("env", "thread").first().single().requestId)
        assertTrue(home().hasPendingRequest)
        assertTrue(checkBadge().isEmpty())
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun newRequestDuringReloadPreventsTheOldClear() = runBlocking {
        shell(question)
        val closed = db.refreshRequestBadge("env", "thread", { snapshot() }, {
            event("B", "pending", 24)
            family()
        })
        assertTrue(closed.isEmpty())
        assertEquals("B", db.pendingRequests().observePendingForThread("env", "thread").first().single().requestId)
        assertTrue(home().hasPendingRequest)

        db.refreshRequestBadge("env", "thread", { snapshot() }, {
            shell("""{"id":"C","kind":"command"}""")
            family()
        })
        assertEquals("C", db.threads().getById("env", "thread")?.pendingRequestId)
    }

    @Test
    fun idlessQuestionArrivingDuringCheckSurvives() = runBlocking {
        shell()
        event("A", "pending", 10)
        db.refreshRequestBadge("env", "thread", { snapshot() }, {
            shell("""{"kind":"user_input"}""")
            family()
        })
        assertTrue(db.threads().getById("env", "thread")!!.hasPendingRequest)
        assertEquals(listOf("A"), pendingIds())
    }

    @Test
    fun lateFamilyAndDetailCannotReopenAQuestionClearedDuringReload() = runBlocking {
        shell()
        event("A", "pending", 10)
        db.refreshRequestBadge("env", "thread", { snapshot("[$question]") }, {
            checkBadge()
            family(question)
        })
        assertFalse(home().hasPendingRequest)
        assertTrue(pendingIds().isEmpty())
    }

    @Test
    fun delayedFamilyCannotAdoptAQuestionThatAlreadyClosed() = runBlocking {
        shell()
        event("A", "pending", 10)
        db.refreshRequestBadge("env", "thread", { snapshot("[$question]") }, {
            event("A", "resolved", 24)
            family(question)
        })
        assertFalse(home().hasPendingRequest)
        assertEquals("resolved", db.pendingRequests().getById("env", "thread", "A")?.status)
    }

    @Test
    fun questionArrivingAndAnsweredDuringReloadStaysClosed() = runBlocking {
        shell(approval)
        db.refreshRequestBadge("env", "thread", { snapshot("[$question,$approval]") }, {
            event("A", "pending", 24)
            event("A", "resolved", 25)
            family(approval)
        })
        assertEquals(listOf("B"), pendingIds())
        assertEquals("command", home().pendingRequestKind)
    }

    @Test
    fun oldQuestionOutsideHistoryWindowRetiresWhileApprovalStays() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        val closed = checkBadge(snapshot("[$approval]"), family(approval))
        assertTrue(closed.isEmpty())
        assertEquals(listOf("B"), pendingIds())
        assertEquals("command", home().pendingRequestKind)
    }

    @Test
    fun olderSnapshotCannotRestoreResolvedAButCanIntroduceB() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        checkBadge(
            snapshot("""[{"id":"A","kind":"user_input","status":"resolved"}]""",
                """"snapshotSequence":24,"historyCursor":"more""""),
            family(sequence = 25),
        )
        assertFalse(home().hasPendingRequest)
        session.handleThreadStreamItem("thread", snapshot("[$question,$approval]"))
        assertEquals(listOf("B"), pendingIds())
        assertEquals("command", home().pendingRequestKind)
    }

    @Test
    fun onlyLiveEmptyListsPruneUnbadgedRowsAndAdvanceTheCursor() = runBlocking {
        db.environments().upsert(EnvironmentEntity("env", "Test", "http://localhost", ""))
        shell()
        for (marker in listOf("offline", "cached", "queued")) {
            session.applyShellItem(json("""
                {"kind":"snapshot","snapshot":{"snapshotSequence":19,"$marker":true,"threads":[],"projects":[]}}
            """))
            assertEquals(12L, db.environments().getById("env")?.lastShellSequence)
            assertFalse(home().hasPendingRequest)
        }
        session.applyShellItem(json("""
            {"kind":"snapshot","snapshot":{"snapshotSequence":20,"threads":[],"projects":[]}}
        """))
        assertEquals(20L, db.environments().getById("env")?.lastShellSequence)
        assertTrue(db.threads().observeList().first().isEmpty())
    }

    @Test
    fun cachedResolutionCannotCloseARequest() = runBlocking {
        shell()
        event("A", "pending", 10)
        session.handleThreadStreamItem("thread", json("""
            {"kind":"event","sequence":15,"cached":true,"event":{"type":"runtime-request.updated",
             "payload":{"id":"A","kind":"user_input","status":"resolved"}}}
        """))
        assertEquals(listOf("A"), pendingIds())
    }

    @Test
    fun waitingIsPendingInBothEventsAndSnapshots() = runBlocking {
        shell()
        event("A", "waiting", 10)
        assertEquals(listOf("A"), pendingIds())
        checkBadge(snapshot("""[{"id":"B","kind":"command","status":"waiting"}]"""))
        assertEquals(listOf("B"), pendingIds())
    }

    @Test
    fun liveSnapshotOmissionRequestsVerificationEvenWhileFocused() = runBlocking {
        shell()
        event("A", "pending", 10)
        session.setFocusedThread("thread")
        session.takeBadgeChecks()
        session.handleThreadStreamItem("thread", snapshot(fields = """"snapshotSequence":22"""))
        assertTrue(session.takeBadgeChecks().isEmpty())
        session.handleThreadStreamItem("thread", snapshot())
        assertEquals(setOf("thread"), session.takeBadgeChecks().keys)
        assertTrue(home().hasPendingRequest)
        checkBadge()
        assertTrue(pendingIds().isEmpty())
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun oldSnapshotRestoringAnOmittedRequestSchedulesAnotherCheck() = runBlocking {
        shell()
        event("A", "pending", 10)
        checkBadge(snapshot(fields = """"snapshotSequence":24,"historyCursor":"more""""), family(sequence = 25))
        assertFalse(home().hasPendingRequest)
        session.takeBadgeChecks()
        session.handleThreadStreamItem("thread", snapshot("[$question]"))
        assertEquals(setOf("thread"), session.takeBadgeChecks().keys)
        checkBadge()
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun archiveRowMovesThreadOffHomeAndConfirmsOrRetainsItsBadge() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        val empty = json("""{"snapshotSequence":23,"threads":[],"projects":[]}""")
        session.applyShellSnapshot(empty, archiveOnly = false)
        val cached = json("""
            {"snapshotSequence":24,"cached":true,"threads":[{"id":"thread","pendingRuntimeRequest":null}]}
        """)
        db.refreshRequestBadge("env", "thread", { snapshot() }, { empty }, { cached })
        assertTrue(home().archivedAt == null && home().hasPendingRequest)
        db.refreshRequestBadge("env", "thread", { snapshot() }, { empty }, { family(approval) })
        assertTrue(home().archivedAt != null)
        assertEquals("command", home().pendingRequestKind)
        session.applyShellSnapshot(empty, archiveOnly = true)
        assertTrue(home().hasPendingRequest)
        db.refreshRequestBadge("env", "thread", { snapshot() }, { empty }, { family() })
        assertTrue(home().archivedAt != null)
        assertFalse(home().hasPendingRequest)
        session.applyShellSnapshot(empty, archiveOnly = true)
        assertTrue(db.threads().observeList().first().isEmpty())
    }

    @Test
    fun archivedDetailUsesTheArchiveDirectlyAndKeepsDetailOnlyRequests() = runBlocking {
        shell(question)
        val detail = json("""
            {"kind":"snapshot","snapshotSequence":22,"historyCursor":"more",
             "projection":{"thread":{"id":"thread","archivedAt":"2026-01-01T00:00:00Z"},
             "runtimeRequests":[$approval]}}
        """)
        db.refreshRequestBadge("env", "thread", { detail }, { error("Active threads only") }, { family() })
        assertTrue(home().archivedAt != null)
        assertEquals(listOf("B"), pendingIds())
        assertEquals("command", home().pendingRequestKind)
    }

    @Test
    fun onlyAConfirmedMissingThreadRemovesItsRequestsAndAlerts() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        session.applyShellItem(json("""
            {"kind":"thread.removed","sequence":16,"location":"active","threadId":"thread"}
        """))
        assertTrue(home().hasPendingRequest)
        var cancelled = false
        fun missing(id: String, cached: Boolean = false) = RpcFailureException(
            "11", "Failed to load", Json.parseToJsonElement("""
                [{"_tag":"Fail","error":{"_tag":"OrchestrationV2GetThreadProjectionError",
                  "threadId":"thread","cached":$cached,"cause":{"name":"OrchestratorProjectionError",
                  "cause":{"name":"ProjectionStoreThreadNotFoundError",
                  "message":"No orchestration projection exists for thread $id."}}}}]
            """),
        )
        suspend fun checkMissing(error: RpcFailureException) {
            db.refreshRequestBadge(
                "env", "thread", { throw error }, { error("No family for a missing thread") },
                onDeleted = { cancelled = true },
            )
        }
        for (error in listOf(missing("parent"), missing("thread", cached = true), RpcFailureException("11", "offline"))) {
            assertEquals(error, runCatching { checkMissing(error) }.exceptionOrNull())
            assertFalse(cancelled)
            assertTrue(home().hasPendingRequest)
        }
        checkMissing(missing("thread"))
        assertTrue(cancelled)
        assertTrue(db.threads().observeList().first().isEmpty())
        assertTrue(pendingIds().isEmpty())
    }

    @Test
    fun aShellListAloneCannotCloseAnUnansweredForm() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        shell()
        assertTrue(home().hasPendingRequest)
        assertEquals(listOf("A"), pendingIds())
    }

    @Test
    fun newListEvidenceCanRecoverAnInferredAbsenceButNotAnAnsweredRequest() = runBlocking {
        shell(question)
        checkBadge()
        session.takeBadgeChecks()
        shell(question)
        assertFalse(home().hasPendingRequest)
        shell(question, 25)
        assertTrue(home().hasPendingRequest)
        assertEquals(setOf("thread"), session.takeBadgeChecks().keys)
        event("A", "pending", 25)
        assertEquals(listOf("A"), pendingIds())
        event("A", "resolved", 26)
        shell(question, 27)
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun anOldResolutionCannotHideADifferentShellOnlyRequest() = runBlocking {
        shell(question)
        event("A", "resolved", 13)
        shell(approval, 14)
        shell(question, 15)
        assertEquals("B", db.threads().getById("env", "thread")?.pendingRequestId)
        assertEquals("command", home().pendingRequestKind)
    }

    @Test
    fun verificationCannotReplaceAFormDeliveredDuringTheListRead() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        db.refreshRequestBadge("env", "thread", { snapshot("[$question]") }, {
            session.handleThreadStreamItem("thread", json("""
                {"kind":"event","sequence":11,"event":{"type":"turn-item.updated",
                  "payload":{"type":"user_input_request","id":"turn-A","requestId":"A","status":"waiting",
                    "questions":[{"id":"q","question":"Which option?"}]}}}
            """))
            family(question)
        })
        val saved = db.pendingRequests().getById("env", "thread", "A")!!
        assertEquals("turn-A", T3ProtocolParser.requestItemId(saved.payloadJson))
        assertTrue(saved.payloadJson.contains("Which option?"))
        assertEquals(listOf("A"), pendingIds())
    }

    @Test
    fun stalePendingApprovalCannotReopenAnyTerminalState() = runBlocking {
        shell()
        for ((index, status) in listOf("resolved", "cancelled", "expired").withIndex()) {
            val id = "approval-$index"
            val waiting = """{"id":"$id","kind":"command","status":"pending"}"""
            val sequence = 20 + index * 10
            fun change(seq: Int, state: String) = json("""
                {"kind":"event","sequence":$seq,"event":{"type":"runtime-request.updated",
                  "payload":{"id":"$id","kind":"command","status":"$state"}}}
            """)
            session.handleThreadStreamItem("thread", change(sequence, "pending"))
            session.handleThreadStreamItem("thread", change(sequence + 1, status))
            session.handleThreadStreamItem("thread", change(sequence, "pending"))
            session.handleThreadStreamItem("thread", change(sequence + 2, "pending"))
            session.handleThreadStreamItem("thread", snapshot(
                "[$waiting]", """"snapshotSequence":${sequence + 3},"historyCursor":"more"""",
            ))
            assertEquals(status, db.pendingRequests().getById("env", "thread", id)?.status)
            assertFalse(home().hasPendingRequest)
            assertTrue(pendingIds().isEmpty())
        }
    }

    @Test
    fun lateApprovalFormEnrichesAnEnvelopeWithoutRevertingTheCursorOrDecisions() = runBlocking {
        shell(approval)
        session.handleThreadStreamItem("thread", snapshot("[$approval]"))
        session.handleThreadStreamItem("thread", json("""
            {"kind":"event","sequence":19,"event":{"type":"turn-item.updated",
              "payload":{"type":"approval_request","requestKind":"command","id":"item-B",
              "requestId":"B","status":"waiting","options":[{"decision":"accept","label":"Allow once"}]}}}
        """))
        val saved = db.pendingRequests().getById("env", "thread", "B")!!
        assertEquals(22L, saved.observedSequence)
        assertEquals(22L, db.threads().getById("env", "thread")?.lastSyncedSequence)
        assertEquals(listOf("accept"), T3ProtocolParser.approvalOptions(saved.payloadJson).map { it.decision })
    }

    @Test
    fun aDelayedCheckCannotClobberALocalDecisionOrReviveItsListBadge() = runBlocking {
        shell(approval)
        session.handleThreadStreamItem("thread", snapshot("[$approval]"))
        db.refreshRequestBadge("env", "thread", { snapshot("[$approval]") }, {
            db.confirmRequest("env", "thread", "B", "completed")
            family(approval)
        })
        assertTrue(pendingIds().isEmpty())
        assertEquals("resolved", db.pendingRequests().getById("env", "thread", "B")?.status)
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun nestedCachedAndUnknownStatusesDoNotResolveQuestions() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        session.handleThreadStreamItem("thread", json("""
            {"kind":"event","sequence":11,"event":{"type":"runtime-request.updated",
             "payload":{"id":"A","cached":true,"kind":"user_input","status":"resolved"}}}
        """))
        session.handleThreadStreamItem("thread", json("""
            {"kind":"event","sequence":12,"event":{"type":"turn-item.updated",
              "payload":{"type":"user_input_request","id":"item-A","requestId":"A","status":"unknown"}}}
        """))
        assertEquals(listOf("A"), pendingIds())
        assertTrue(home().hasPendingRequest)
    }

    @Test
    fun replayAfterLotsOfOtherQuestionsCannotResurrectAnAnswer() = runBlocking {
        shell(question)
        event("A", "pending", 1)
        event("A", "resolved", 2)
        for (sequence in 3..38) event("question-$sequence", "resolved", sequence)
        session.handleThreadStreamItem("thread", snapshot(fields = """"snapshotSequence":39,"historyCursor":"more""""))
        event("A", "pending", 1)
        shell(question, 40)
        assertTrue(pendingIds().isEmpty())
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun missingEvidenceLeavesTheNotificationForALaterExplicitResolution() = runBlocking {
        shell(question)
        event("A", "pending", 1)
        assertTrue(checkBadge().isEmpty())
        assertFalse(home().hasPendingRequest)
        val closed = db.refreshRequestBadge(
            "env", "thread",
            { snapshot("""[{"id":"A","kind":"user_input","status":"resolved"}]""") },
            { family() },
            alerted = setOf("A"),
        )
        assertEquals(setOf("A"), closed)
        assertEquals("resolved", db.pendingRequests().getById("env", "thread", "A")?.status)
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun aDelayedResolutionStrengthensAbsenceButDoesNotOverrideANewerPendingForm() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        checkBadge()
        assertEquals("absent", db.pendingRequests().getById("env", "thread", "A")?.status)
        event("A", "resolved", 18)
        val closed = db.pendingRequests().getById("env", "thread", "A")!!
        assertEquals("resolved", closed.status)
        assertEquals(22L, closed.observedSequence)
        shell(question, 25)
        assertFalse(home().hasPendingRequest)
        event("B", "pending", 30)
        event("B", "resolved", 28)
        assertEquals(listOf("B"), pendingIds())
    }

    private fun card(id: String, kind: String = "secret", result: String = "saved") =
        """{"id":"$id","type":"${kind}_request","${kind}Status":"$result",
            "status":"${if (result == "pending") "waiting" else "completed"}","nodeId":"node"}"""

    private fun cardSummary(id: String) = """{"id":"$id","kind":"user_input","userOnly":true}"""

    private fun cards(vararg items: String, cached: Boolean = false) = json("""
        {"kind":"snapshot","snapshotSequence":22,"historyCursor":null,"hasMoreHistory":false,"cached":$cached,
         "projection":{"thread":{"id":"thread"},"runtimeRequests":[],
            "visibleTurnItems":[${items.joinToString(",") { """{"item":$it}""" }}]}}
    """)

    @Test
    fun aFinishedDelegatesLinkIsStillOpenButNoLongerCallsForAttention() = runBlocking {
        session.applyShellItem(json("""
            {"kind":"thread.updated","sequence":12,"thread":{"id":"thread","status":"completed",
             "activityRunStatus":null,"delegatedFrom":{"environmentId":"other","threadId":"parent"},
             "pendingRuntimeRequest":${cardSummary("link")}}}
        """))
        assertTrue(home().hasPendingRequest)
        assertFalse(home().needsAttention())
    }

    @Test
    fun aCompletedCardRetiresOnlyItsOwnAlertAndSurvivesShellReplay() = runBlocking {
        shell(cardSummary("secret"))
        val page = cards(card("secret"), card("other", "link", "pending"))
        val closed = db.refreshRequestBadge(
            "env", "thread", { page }, { family(cardSummary("other")) }, alerted = setOf("secret", "other"),
        )
        assertEquals(setOf("secret"), closed)
        assertEquals("other", db.threads().getById("env", "thread")?.pendingRequestId)
        shell(cardSummary("secret"), 25)
        assertEquals("other", db.threads().getById("env", "thread")?.pendingRequestId)
        assertTrue(pendingIds().isEmpty())
    }

    @Test
    fun cardEventsAndSnapshotsNeedAnExplicitLiveResult() = runBlocking {
        shell(cardSummary("link"))
        session.handleThreadStreamItem("thread", cards(card("link", "link", "linked"), cached = true))
        assertTrue(home().hasPendingRequest)
        session.handleThreadStreamItem("thread", json("""
            {"kind":"event","sequence":23,"event":{"type":"turn-item.updated","payload":${card("link", "link", "linked")}}}
        """))
        assertFalse(home().hasPendingRequest)
        shell(cardSummary("secret"), 24)
        val page = cards(card("secret", "secret", "pending"))
        assertTrue(checkBadge(page, family(cardSummary("secret"))).isEmpty())
        assertTrue(home().hasPendingRequest)
        session.handleThreadStreamItem("thread", json("""
            {"kind":"snapshot","snapshotSequence":26,"historyCursor":null,"hasMoreHistory":false,
             "projection":{"thread":{"id":"thread"},"runtimeRequests":[],"turnItems":[${card("secret")}]}}
        """))
        assertFalse(home().hasPendingRequest)
        shell(cardSummary("secret"), 30)
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun aPostedAlertCanStillBeVerifiedAfterAnOmittedThreadLeavesHome() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        checkBadge()
        session.applyShellItem(json("""
            {"kind":"thread.removed","sequence":24,"threadId":"thread","location":"active"}
        """))
        assertTrue(db.threads().observeList().first().isEmpty())
        suspend fun verify(page: JsonObject) = db.refreshRequestBadge(
            "env", "thread", { page }, { family() }, alerted = setOf("A"),
        )
        assertTrue(verify(snapshot()).isEmpty())
        assertTrue(verify(snapshot("[$question]")).isEmpty())
        val closed = verify(snapshot("""[{"id":"A","kind":"user_input","status":"resolved"}]"""))
        assertEquals(setOf("A"), closed)
        assertTrue(db.threads().observeList().first().isEmpty())
        assertTrue(pendingIds().isEmpty())
    }

    @Test
    fun activeRemovalsStillCheckAnAlreadyArchivedQuestion() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        session.applyShellSnapshot(json("""
            {"snapshotSequence":22,"projects":[],"threads":[{"id":"thread","pendingRuntimeRequest":$question}]}
        """), archiveOnly = true)
        assertTrue(home().archivedAt != null)
        session.takeBadgeChecks()
        session.applyShellItem(json("""
            {"kind":"thread.removed","sequence":23,"location":"active","threadId":"thread"}
        """))
        assertEquals(setOf("thread"), session.takeBadgeChecks().keys)
        assertTrue(home().hasPendingRequest)
    }

    private suspend fun verifyAnswerAheadOfReplay() {
        shell(question)
        event("A", "pending", 10)
        val answered = snapshot("""[{"id":"A","kind":"user_input","status":"resolved"}]""",
            """"snapshotSequence":100,"historyCursor":"more"""")
        checkBadge(answered, family(sequence = 104))
        assertEquals(10L, db.threads().getById("env", "thread")?.lastSyncedSequence)
        assertFalse(home().hasPendingRequest)
        session.takeBadgeChecks()
    }

    @Test
    fun anIndependentVerificationAheadOfTheRestoredServerCannotHideAQuestion() = runBlocking {
        verifyAnswerAheadOfReplay()
        shell(question, 35)
        assertEquals(setOf("thread"), session.takeBadgeChecks().keys)
        event("A", "pending", 20)
        assertEquals(setOf("thread"), session.takeBadgeChecks().keys)
        val pending = snapshot("[$question]", """"snapshotSequence":30,"historyCursor":"more"""")
        session.handleThreadStreamItem("thread", pending, cursorAtSubscribe = 20)
        assertEquals(setOf("thread"), session.takeBadgeChecks().keys)
        assertFalse(home().hasPendingRequest)
        checkBadge(pending, family(question, sequence = 35))
        assertEquals(listOf("A"), pendingIds())
        assertEquals(30L, db.pendingRequests().getById("env", "thread", "A")?.observedSequence)
        assertTrue(home().hasPendingRequest)
    }

    @Test
    fun aVerificationInFlightBeforeAnAnswerCannotLookLikeARestore() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        db.refreshRequestBadge("env", "thread", { snapshot("[$question]") }, {
            val resolved = snapshot("""[{"id":"A","kind":"user_input","status":"resolved"}]""",
                """"snapshotSequence":100,"historyCursor":"more"""")
            checkBadge(resolved, family(sequence = 104))
            family(question, sequence = 35)
        })
        assertFalse(home().hasPendingRequest)
        assertTrue(pendingIds().isEmpty())
    }

    @Test
    fun aDelayedListQuestionDoesNotHideASubagentApproval() = runBlocking {
        val row = """{"id":"thread","lineage":{"relationshipToParent":"subagent"},"pendingRuntimeRequest":$question}"""
        shell(question)
        session.handleThreadStreamItem("thread", snapshot("[$question,$approval]"))
        assertEquals("command", home().pendingRequestKind)
        session.applyShellItem(json("""{"kind":"thread.updated","sequence":11,"thread":$row}"""))
        assertTrue(home().isSubagent)
        assertEquals("command", home().pendingRequestKind)
        session.applyShellSnapshot(json("""
            {"snapshotSequence":15,"threads":[$row],"projects":[]}
        """), archiveOnly = false)
        assertEquals("command", home().pendingRequestKind)
        assertEquals("B", db.threads().getById("env", "thread")?.pendingRequestId)
    }

    @Test
    fun anEmptyListDeltaPreservesAnEarlierDetailOnlyForm() = runBlocking {
        event("A", "pending", 15)
        assertTrue(db.threads().observeList().first().isEmpty())
        shell()
        assertTrue(home().hasPendingRequest)
        assertEquals("A", db.threads().getById("env", "thread")?.pendingRequestId)
    }

    @Test
    fun anActiveRemovalCannotDeleteAnUnverifiedRequest() = runBlocking {
        shell()
        event("A", "pending", 12)
        val pending = db.pendingRequests()
        pending.upsert(pending.getById("env", "thread", "A")!!.copy(status = "unverified"))
        db.threads().upsert(db.threads().getById("env", "thread")!!.withBadge(null, null))
        session.takeBadgeChecks()
        session.applyShellItem(json("""
            {"kind":"thread.removed","sequence":23,"location":"active","threadId":"thread"}
        """))
        assertEquals("unverified", pending.getById("env", "thread", "A")?.status)
        assertEquals(setOf("thread"), session.takeBadgeChecks().keys)
    }

    @Test
    fun arrivalOfTheFormPreservesARequestsKnownCreationTime() = runBlocking {
        shell()
        session.handleThreadStreamItem("thread", json("""
            {"kind":"event","sequence":10,"event":{"type":"runtime-request.updated",
                "payload":{"id":"A","kind":"command","status":"pending","createdAt":"2026-03-03T03:00:00Z"}}}
        """))
        val dao = db.pendingRequests()
        val timestamp = dao.getById("env", "thread", "A")!!.createdAt
        assertTrue(timestamp > 0L)
        session.handleThreadStreamItem("thread", json("""
            {"kind":"event","sequence":11,"event":{"type":"turn-item.updated",
                "payload":{"type":"approval_request","id":"turn-A","requestId":"A","status":"waiting"}}}
        """))
        assertEquals(timestamp, dao.getById("env", "thread", "A")!!.createdAt)
    }

    @Test
    fun aLocalAnswerReceiptAlsoSurvivesReplayUntilAConfirmedRestore() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        db.confirmRequest("env", "thread", "A", "completed", sequence = 100)
        event("A", "pending", 11)
        assertFalse(home().hasPendingRequest)
        assertEquals(100L, db.pendingRequests().getById("env", "thread", "A")?.observedSequence)
        checkBadge(snapshot("[$question]"), family(question))
        assertEquals(listOf("A"), pendingIds())
        assertTrue(home().hasPendingRequest)
    }

    private suspend fun waitingForm() {
        shell(question)
        session.handleThreadStreamItem("thread", json("""
            {"kind":"event","sequence":11,"event":{"type":"turn-item.updated",
             "payload":{"type":"user_input_request","id":"turn-A","requestId":"A","status":"waiting",
                "questions":[{"id":"q","question":"Which option?"}]}}}
        """))
    }

    @Test
    fun aMatchingLiveListAndFormNeedNoAdditionalDetailDownload() = runBlocking {
        waitingForm()
        var lists = 0
        var snapshots = 0
        repeat(10) {
            db.refreshRequestBadge("env", "thread", {
                snapshots++
                snapshot("[$question]")
            }, {
                lists++
                family(question)
            }, alerted = setOf("A"))
        }
        assertEquals(10, lists)
        assertEquals(0, snapshots)
        assertTrue(home().hasPendingRequest)
        assertEquals(listOf("A"), pendingIds())
    }

    @Test
    fun theFirstListReadCannotClearAFormEvenIfItIsEmpty() = runBlocking {
        waitingForm()
        val calls = mutableListOf<String>()
        val closed = db.refreshRequestBadge("env", "thread", {
            calls.add("detail")
            snapshot()
        }, {
            calls.add("list")
            if (calls.size == 1) family() else family(question)
        })
        assertEquals(listOf("list", "detail", "list"), calls)
        assertTrue(closed.isEmpty())
        assertEquals(listOf("A"), pendingIds())
        assertTrue(home().hasPendingRequest)
    }

    @Test
    fun aDifferentOutstandingAlertRequiresCheckingDetailEvenWithAMatchingForm() = runBlocking {
        waitingForm()
        val closed = db.refreshRequestBadge("env", "thread", {
            snapshot("""[$question,{"id":"B","status":"resolved","kind":"command"}]""")
        }, { family(question) }, alerted = setOf("A", "B"))
        assertEquals(setOf("B"), closed)
        assertEquals(listOf("A"), pendingIds())
    }

    @Test
    fun aRestoredLinkCardIsNotTreatedAsAnAndroidQuestion() = runBlocking {
        shell(cardSummary("link"))
        checkBadge(cards(card("link", "link", "linked")))
        assertFalse(home().hasPendingRequest)
        shell(cardSummary("link"), 31)
        val waiting = cards(card("link", "link", "pending"))
        val earlier = JsonObject(waiting + ("snapshotSequence" to Json.parseToJsonElement("15")))
        checkBadge(earlier, family(cardSummary("link"), sequence = 31))
        assertTrue(home().hasPendingRequest)
        assertEquals("user_only", home().pendingRequestKind)
        assertTrue(pendingIds().isEmpty())
    }

    @Test
    fun aRestoredQuestionCanReopenAfterALaterGlobalShellRevivesItsBadge() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        checkBadge(snapshot(fields = """"snapshotSequence":100,"historyCursor":"more""""), family(sequence = 104))
        shell(question, 125)
        assertTrue(home().hasPendingRequest)
        checkBadge(snapshot("[$question]"), family(question, sequence = 126))
        assertEquals(listOf("A"), pendingIds())
    }

    @Test
    fun aCachedRequestWithinLiveDetailCannotResolveAForm() = runBlocking {
        shell(question)
        event("A", "pending", 10)
        val mixed = snapshot("""[{"id":"A","kind":"user_input","status":"resolved","cached":true}]""")
        assertTrue(checkBadge(mixed).isEmpty())
        session.handleThreadStreamItem("thread", mixed)
        assertTrue(home().hasPendingRequest)
        assertEquals(listOf("A"), pendingIds())
    }

    @Test
    fun aRestoredSubagentApprovalCanReopenEvenWhenReplayReachedItsDecision() = runBlocking {
        shell(approval)
        session.handleThreadStreamItem("thread", json("""
            {"kind":"event","sequence":100,"event":{"type":"runtime-request.updated",
                "payload":{"id":"B","status":"resolved","kind":"command"}}}
        """))
        assertFalse(home().hasPendingRequest)
        session.takeBadgeChecks()
        session.applyShellSnapshot(json("""
            {"snapshotSequence":35,"projects":[],"threads":[{"id":"thread",
             "lineage":{"relationshipToParent":"subagent"},"pendingRuntimeRequest":$approval}]}
        """), archiveOnly = false)
        assertTrue(home().isSubagent)
        assertFalse(home().hasPendingRequest)
        val suppressedId = session.takeBadgeChecks()["thread"]
        assertEquals("B", suppressedId)
        db.refreshRequestBadge("env", "thread", { snapshot("[$approval]") }, { family(approval) },
            suppressedId = suppressedId)
        assertEquals(listOf("B"), pendingIds())
        assertEquals("command", home().pendingRequestKind)
        // The child can be approved elsewhere before it is opened on Android.
        val resolved = snapshot("""[{"id":"B","kind":"command","status":"resolved"}]""",
            """"snapshotSequence":23,"historyCursor":"more"""")
        assertEquals(setOf("B"), checkBadge(resolved, family(sequence = 24)))
        assertFalse(home().hasPendingRequest)
        assertEquals(100L, db.threads().getById("env", "thread")?.lastSyncedSequence)
    }

    @Test
    fun aSeparateClosedRequestDoesNotForceEveryWaitingFormToReload() = runBlocking {
        waitingForm()
        checkBadge(snapshot("""[$question,{"id":"B","status":"resolved","kind":"command"}]"""))
        var reloads = 0
        db.refreshRequestBadge("env", "thread", {
            reloads++
            snapshot("[$question]")
        }, { family(question) })
        assertEquals(0, reloads)
        assertEquals(listOf("A"), pendingIds())
    }

    @Test
    fun aQuestionHiddenByAnApprovalIsAnnouncedOnceConfirmed() = runBlocking {
        shell(approval)
        session.handleThreadStreamItem("thread", snapshot("[$approval]"))
        session.takeBadgeChecks()
        shell(question, 35)
        assertEquals("command", home().pendingRequestKind)
        session.reloadThread("thread")
        val suppressed = session.takeBadgeChecks()["thread"]
        assertEquals("A", suppressed)
        val announcements = mutableListOf<String?>()
        db.refreshRequestBadge("env", "thread", {
            snapshot("""[$question,{"id":"B","kind":"command","status":"resolved"}]""",
                """"snapshotSequence":35,"historyCursor":"more"""")
        }, { family(question, sequence = 35) }, suppressedId = suppressed,
            onConfirmed = { announcements.add(it.pendingRequestId) })
        assertEquals(listOf("A"), announcements)
        assertEquals("user_input", home().pendingRequestKind)
    }

    @Test
    fun aCursorAdvancingDuringVerificationIsNotARestore() = runBlocking {
        shell(question)
        event("A", "resolved", 100)
        shell(question, 14)
        val suppressed = session.takeBadgeChecks()["thread"]
        assertEquals("A", suppressed)
        db.refreshRequestBadge("env", "thread", { snapshot("[$question]") }, {
            session.handleThreadStreamItem("thread", json("""{"kind":"unknown-event","sequence":101}"""))
            family(question)
        }, suppressedId = suppressed, onConfirmed = { error("Do not announce a stale answer") })
        assertTrue(pendingIds().isEmpty())
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun aRestoredLinkCardAtTheSavedCursorReturnsWithoutAnAnswerForm() = runBlocking {
        shell(cardSummary("link"))
        val firstDecision = cards(card("link", "link", "linked")).toMutableMap()
        firstDecision["snapshotSequence"] = JsonPrimitive(100)
        session.handleThreadStreamItem("thread", JsonObject(firstDecision))
        assertFalse(home().hasPendingRequest)
        session.takeBadgeChecks()
        shell(cardSummary("link"), 17)
        val waiting = cards(card("link", "link", "pending")).toMutableMap()
        waiting["snapshotSequence"] = JsonPrimitive(16)
        val id = session.takeBadgeChecks()["thread"]
        assertEquals("link", id)
        db.refreshRequestBadge("env", "thread", { JsonObject(waiting) },
            { family(cardSummary("link"), sequence = 17) }, suppressedId = id)
        assertTrue(home().hasPendingRequest)
        assertEquals("user_only", home().pendingRequestKind)
        assertTrue(pendingIds().isEmpty())
        assertEquals(setOf("link"), checkBadge(cards(card("link", "link", "linked")), family()))
        assertFalse(home().hasPendingRequest)
    }

    @Test
    fun aLiveApprovalAlsoTakesPrecedenceOverAUserOnlyCard() = runBlocking {
        shell(cardSummary("secret"))
        session.handleThreadStreamItem("thread", snapshot("[$approval]"))
        assertEquals(listOf("B"), pendingIds())
        assertEquals("command", home().pendingRequestKind)
    }

    @Test
    fun aRestoreCanRetireAnApprovalCreatedAfterTheBackupWithoutCancellingItsAlert() = runBlocking {
        shell(approval)
        session.handleThreadStreamItem("thread",
            snapshot("[$approval]", """"snapshotSequence":100,"historyCursor":"more""""))
        assertEquals(100L, db.threads().getById("env", "thread")?.lastSyncedSequence)
        val closed = db.refreshRequestBadge("env", "thread", { snapshot() }, { family() }, alerted = setOf("B"))
        assertTrue(closed.isEmpty())
        assertFalse(home().hasPendingRequest)
        val record = db.pendingRequests().getById("env", "thread", "B")!!
        assertEquals("absent", record.status)
        assertEquals(22L, record.observedSequence)
    }

    @Test
    fun anUnopenedChildCanCloseAPreRestoreFormOnAnExplicitResolution() = runBlocking {
        shell(approval)
        checkBadge(snapshot("[$approval]", """"snapshotSequence":100,"historyCursor":"more""""),
            family(approval, sequence = 101))
        assertEquals(null, db.threads().getById("env", "thread")?.lastSyncedSequence)
        assertEquals(listOf("B"), pendingIds())
        val resolved = snapshot("""[{"id":"B","status":"resolved","kind":"command"}]""")
        assertTrue(checkBadge(resolved, family(approval)).isEmpty())
        assertEquals(listOf("B"), pendingIds())
        assertEquals(setOf("B"), checkBadge(resolved, family()))
        assertFalse(home().hasPendingRequest)
        assertEquals(22L, db.pendingRequests().getById("env", "thread", "B")?.observedSequence)
    }

    @Test
    fun aNewerFormDuringARewindCheckStillWinsOverAbsenceOrResolution() = runBlocking {
        shell(question)
        event("A", "pending", 100)
        db.refreshRequestBadge("env", "thread", { snapshot() }, {
            event("A", "pending", 101)
            family()
        })
        assertEquals(listOf("A"), pendingIds())
        val resolved = snapshot("""[{"id":"A","kind":"user_input","status":"resolved"}]""")
        val closed = db.refreshRequestBadge("env", "thread", { resolved }, {
            event("A", "pending", 102)
            family()
        })
        assertTrue(closed.isEmpty())
        assertEquals(listOf("A"), pendingIds())
        assertEquals(102L, db.pendingRequests().getById("env", "thread", "A")?.observedSequence)
    }

    @Test
    fun aSnapshotWithoutTheFormKeepsTheQuestionAndApprovalPayloads() = runBlocking {
        shell()
        event("A", "pending", 10)
        for ((id, type, fields) in listOf(
            Triple("A", "user_input_request", """"questions":[{"id":"q","question":"Which option?"}]"""),
            Triple("B", "approval_request", """"requestKind":"command","command":"git status""""),
        )) {
            session.handleThreadStreamItem("thread", json("""
                {"kind":"event","sequence":${if (id == "A") 11 else 12},"event":{"type":"turn-item.updated",
                 "payload":{"id":"item-$id","requestId":"$id","type":"$type","status":"waiting",$fields}}}
            """))
        }
        session.handleThreadStreamItem("thread", snapshot("[$question,$approval]"))
        val pending = db.pendingRequests()
        assertTrue(pending.getById("env", "thread", "A")!!.payloadJson.contains("Which option?"))
        assertTrue(pending.getById("env", "thread", "B")!!.payloadJson.contains("git status"))
    }
}
