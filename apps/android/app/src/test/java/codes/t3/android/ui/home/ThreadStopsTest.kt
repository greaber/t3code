package codes.t3.android.ui.home

import codes.t3.android.data.SidebarInfo
import codes.t3.android.data.ThreadListRow
import codes.t3.android.protocol.InboxStatus
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.sync.MirrorRoutes
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ThreadStopsTest {
    private val routes = MirrorRoutes(setOf("here", "there"))
    private val order = SidebarOrder()
    private val alerts = ThreadStops()
    private val delivered = mutableListOf<String>()
    private val running = ThreadListRow(
        "here", "root", "p", "Title", "running", null, null, false, null, false, null,
        null, null, null, false, updatedAt = 900, sidebar = SidebarInfo(sidebarStatus = "running"),
    )
    private fun done(at: Long) = running.copy(status = "completed", sidebar = SidebarInfo(sidebarStatus = "completed", completedAt = at))

    private fun see(now: Long, vararg threads: ThreadListRow, connected: Set<String> = routes.activeIds): Long? =
        alerts.observe(order.arrange(threads.toList(), routes, connected, now), now) { delivered.add(it.thread.threadId) }

    @Test fun upgradedCacheWithoutShellMetadataDoesNotReplayOldFinishes() {
        see(0, done(1).copy(sidebar = SidebarInfo()))
        see(10, done(1))
        see(6_000, done(1))
        assertTrue(delivered.isEmpty())
    }

    @Test fun aCachedActiveRunCompletingDuringReplayAlertsOnlyAfterTheListIsCurrent() {
        see(0, running, connected = emptySet())
        see(100, done(100), connected = emptySet())
        see(6_000, done(100), connected = emptySet())
        assertTrue(delivered.isEmpty())
        assertEquals(12_000L, see(7_000, done(100)))
        see(12_000, done(100))
        assertEquals(listOf("root"), delivered)
    }

    @Test fun disconnectAndBackgroundWaitDoNotReleaseTheChildsHold() {
        val child = running.copy(environmentId = "there", threadId = "child",
            sidebar = SidebarInfo(parentEnvironmentId = "here", parentThreadId = "root", sidebarStatus = "running"))
        val parent = done(200)
        see(0, running, child)
        see(200, parent, child)
        see(1_000, parent, child, connected = setOf("here"))
        see(7_000, parent, child, connected = setOf("here"))
        val parked = child.copy(status = "completed", sidebar = child.sidebar.copy(sidebarStatus = "idle"))
        see(8_000, parent, parked)
        see(14_000, parent, parked)
        assertTrue(delivered.isEmpty())
        val finished = parked.copy(sidebar = parked.sidebar.copy(sidebarStatus = "completed"))
        see(15_000, parent, finished)
        see(20_000, parent, finished)
        assertEquals(listOf("root"), delivered)
    }

    @Test fun aReadResultDoesNotAlertDuringReplayButAnUnseenAutomaticSettlementDoes() {
        see(0, done(1), connected = emptySet())
        see(10, done(1))
        val readElsewhere = done(2).copy(lastVisitedAt = 3)
        see(20, readElsewhere)
        see(6_000, readElsewhere)
        assertTrue(delivered.isEmpty())
        see(7_000, running)
        see(8_000, done(8_000))
        val autoSettled = done(8_000).copy(settledOverride = "settled", settledAt = 8_000)
        see(8_100, autoSettled)
        see(13_000, autoSettled)
        assertEquals(listOf("root"), delivered)
    }

    @Test fun onlyNotifiesAfterAnUninterruptedStopAndOnlyOnce() {
        see(0, done(1))
        see(6_000, done(1))
        see(6_100, running)
        assertEquals(12_000L, see(7_000, done(7_000)))
        see(11_999, running)
        see(14_000, running)
        see(16_000, done(16_000))
        assertEquals(23_000L, see(18_000, done(18_000)))
        see(22_999, done(18_000).copy(title = "Renamed"))
        assertTrue(delivered.isEmpty())
        see(23_000, done(18_000))
        see(31_000, done(18_000))
        assertEquals(listOf("root"), delivered)
    }

    @Test fun aDelegateListedOnItsOwnReportsItsOwnStop() {
        val lineage = SidebarInfo(parentEnvironmentId = "there", parentThreadId = "missing")
        val task = running.copy(sidebar = lineage.copy(sidebarStatus = "running"))
        val finished = done(500).copy(sidebar = lineage.copy(sidebarStatus = "completed", completedAt = 500))
        see(0, task)
        see(500, finished)
        see(5_500, finished)
        assertEquals(listOf("root"), delivered)
    }

    @Test fun aCancelledFollowUpDoesNotReleaseTheOlderActivityRun() {
        val parsed = T3ProtocolParser.parseThreadShell(Json.parseToJsonElement("""
            {"id":"child","status":"cancelled","activityRunStatus":"running","latestRunId":"follow-up",
             "delegatedFrom":{"environmentId":"here","threadId":"root"}}
        """).jsonObject)!!
        val child = running.copy(environmentId = "there", threadId = parsed.threadId,
            status = parsed.status, sidebar = parsed.sidebar)
        assertEquals("running", child.runtime)
        see(0, running, child)
        see(500, done(500), child)
        see(6_000, done(500), child)
        assertTrue(delivered.isEmpty())
    }

    @Test fun remoteWorkAndReconnectHoldTheParentAndOnlyItsFinalResultAlerts() {
        val child = running.copy(environmentId = "there", threadId = "child",
            sidebar = SidebarInfo(parentEnvironmentId = "here", parentThreadId = "root", childRunLive = true))
        val parent = done(200)
        see(0, running, child)
        see(200, parent)
        see(1_000, parent, child)
        see(7_000, parent, child)
        val returned = child.copy(status = "completed", sidebar = child.sidebar.copy(childRunLive = false, completedAt = 8_000))
        see(8_000, parent, returned)
        see(9_000, parent, returned, connected = setOf("there"))
        see(15_000, parent, returned)
        see(19_999, parent, returned)
        assertTrue(delivered.isEmpty())
        see(20_000, parent, returned)
        assertEquals(listOf("root"), delivered)
    }

    private fun ThreadListRow.says(status: InboxStatus) = copy(sidebar = sidebar.copy(inboxStatus = status))
    private val wait = InboxStatus(waitingFor = listOf(InboxStatus.Wait("the import fix", 50_000)))

    @Test fun aWaitingThreadStaysQuietUntilItHasSomethingForTheUser() {
        fun run(vararg steps: Pair<Long, ThreadListRow>): List<String> {
            val (order, alerts) = SidebarOrder() to ThreadStops()
            val seen = mutableListOf<String>()
            for ((now, t) in steps) alerts.observe(order.arrange(listOf(t), routes, routes.activeIds, now), now) { seen.add(it.thread.threadId) }
            return seen
        }
        val woken = done(1_000).says(wait)
        assertEquals(emptyList<String>(), run(0L to running, 1_000L to woken, 20_000L to woken))
        assertEquals("pinned", emptyList<String>(), run(0L to running, 1_000L to woken.copy(pinnedAt = 1), 20_000L to woken.copy(pinnedAt = 1)))
        val read = woken.copy(lastVisitedAt = 2_000)
        assertEquals("overdue", listOf("root"), run(0L to running, 1_000L to woken, 53_000L to woken, 58_000L to woken))
        assertEquals("overdue after it was read", listOf("root"), run(0L to running, 1_000L to read, 53_000L to read, 58_000L to read))
        assertEquals("overdue after a restart", listOf("root"), run(9_000L to woken, 53_000L to woken, 58_000L to woken))
        assertEquals("overdue before a restart", emptyList<String>(), run(53_000L to woken, 58_000L to woken))
        val checked = woken.copy(sidebar = woken.sidebar.copy(quietStop = true))
        assertEquals("overdue after a quiet check", listOf("root"), run(0L to running, 1_000L to checked, 53_000L to checked, 58_000L to checked))
        val twice = done(1_000).says(InboxStatus(waitingFor = wait.waitingFor + InboxStatus.Wait("a review", 70_000)))
        assertEquals("each wait that runs out", listOf("root", "root"),
            run(0L to running, 1_000L to twice, 53_000L to twice, 58_000L to twice, 70_000L to twice, 75_000L to twice))
        val busy = woken.copy(sidebar = woken.sidebar.copy(sidebarStatus = "idle"))
        assertEquals("overdue while subagents work", listOf("root"), run(0L to running, 1_000L to busy, 53_000L to busy, 58_000L to busy))
        val suggested = woken.copy(sidebar = woken.sidebar.copy(suggestionJson =
            """{"id":"s","headline":"Merge it?","reason":"Checks passed.","drafts":[{"label":"Merge","text":"Merge it."}],"order":1}"""))
        assertEquals("a suggestion", listOf("root"), run(0L to running, 1_000L to suggested, 9_000L to suggested))
        val answered = woken.copy(lastVisitedAt = 500, sidebar = woken.sidebar.copy(answeredAt = 1_000))
        assertEquals("an answer", listOf("root"), run(0L to running, 1_000L to answered, 9_000L to answered))
        val offer = woken.says(wait.copy(followUps = listOf("clearer errors")))
        assertEquals("a follow-up", listOf("root"), run(0L to running, 1_000L to offer, 9_000L to offer))
    }

    @Test fun aQuestionAlertsWhileBackgroundWorkGoesOn() {
        val idle = done(1_000).let { it.copy(sidebar = it.sidebar.copy(sidebarStatus = "idle")) }
        val asks = InboxStatus(asks = listOf("Which order?"), askedAt = 900)
        see(0, running, running.copy(threadId = "quiet"))
        for (now in listOf(1_000L, 9_000L)) see(now, idle.says(asks).copy(status = "running"), idle.copy(threadId = "quiet"))
        assertTrue("its run goes on", delivered.isEmpty())
        for (now in listOf(10_000L, 19_000L)) see(now, idle.says(asks), idle.copy(threadId = "quiet"))
        assertEquals(listOf("root"), delivered)

        fun woken(at: Long, asks: InboxStatus, status: String = "idle") = done(at).says(asks).let { it.copy(sidebar = it.sidebar.copy(sidebarStatus = status)) }
        for (now in listOf(20_000L, 29_000L)) see(now, woken(20_000, asks))
        assertEquals("a subagent returned, and nothing is new", 1, delivered.size)
        val more = asks.copy(asks = asks.asks + "And when?")
        for (now in listOf(30_000L, 39_000L)) see(now, woken(30_000, more))
        assertEquals("another question", 2, delivered.size)
        for (now in listOf(40_000L, 49_000L)) see(now, woken(40_000, more.copy(askedAt = 39_500)))
        assertEquals("the same questions, asked again", 3, delivered.size)
        for (now in listOf(50_000L, 59_000L)) see(now, woken(50_000, more.copy(askedAt = 39_500), "completed"))
        assertEquals("all work is done", 4, delivered.size)
    }

    @Test fun aQuestionTheUserKnowsIsNotRepeatedWhileBackgroundWorkGoesOn() {
        fun woken(id: String, at: Long, visited: Long? = null) = done(at).says(InboxStatus(asks = listOf("Which order?"), askedAt = 900))
            .let { it.copy(threadId = id, lastVisitedAt = visited, sidebar = it.sidebar.copy(sidebarStatus = "idle")) }
        see(0, running.copy(threadId = "read"), running.copy(threadId = "unread"))
        // The first was read on another device within the grace period, and the app first saw the last one with its question open.
        see(1_000, woken("read", 1_000), woken("unread", 1_000), woken("known", 1_000))
        see(9_000, woken("read", 1_000, visited = 2_000), woken("unread", 1_000), woken("known", 1_000))
        assertEquals(listOf("unread"), delivered)
        for (now in listOf(10_000L, 19_000L)) {
            see(now, woken("read", 10_000, visited = 2_000), woken("unread", 10_000), woken("known", 10_000))
        }
        assertEquals("a subagent returned", listOf("unread"), delivered)
    }

    private fun asking(at: Long, edit: SidebarInfo.() -> SidebarInfo = { this }) =
        done(at).says(InboxStatus(asks = listOf("Which order?"), askedAt = 900))
            .let { it.copy(sidebar = it.sidebar.copy(sidebarStatus = "idle").edit()) }

    @Test fun aQuestionRecordedBeforeItsRunEndsStillAlerts() {
        val asks = asking(1_000).sidebar.inboxStatus
        see(0, running)
        see(900, running.copy(sidebar = running.sidebar.copy(inboxStatus = asks)))
        // Background work makes a running thread read as idle.
        see(950, running.copy(sidebar = SidebarInfo(sidebarStatus = "idle", inboxStatus = asks)))
        for (now in listOf(1_000L, 9_000L)) see(now, asking(1_000))
        assertEquals(listOf("root"), delivered)
    }

    @Test fun aQuestionStillAlertsIfTheStatusArrivesBeforeTheRestOfTheRow() {
        see(0, running)
        see(900, asking(1_000) { copy(completedAt = null) })
        for (now in listOf(1_000L, 9_000L)) see(now, asking(1_000))
        assertEquals(listOf("root"), delivered)
    }

    @Test fun anOverdueWaitAlertsOnceIfTheStatusArrivesBeforeTheRestOfTheRow() {
        fun late(end: Long?) = done(1).says(wait).let { it.copy(sidebar = it.sidebar.copy(sidebarStatus = "idle", completedAt = end)) }
        for (end in listOf(49_000L, 59_500L)) {
            delivered.clear()
            val stops = ThreadStops()
            fun at(now: Long, row: ThreadListRow) =
                stops.observe(order.arrange(listOf(row), routes, routes.activeIds, now), now) { delivered.add(it.thread.threadId) }
            at(0, running)
            for (now in listOf(50_000L, 53_000L, 59_000L)) at(now, late(null))
            for (now in listOf(60_000L, 66_000L, 75_000L)) at(now, late(end))
            assertEquals("the run ended at $end", listOf("root"), delivered)
        }
    }

    @Test fun aLineTakenOffTheCardIsNoNews() {
        fun listed(at: Long, asks: List<String>, followUps: List<String> = emptyList()) =
            asking(at) { copy(inboxStatus = InboxStatus(asks = asks, followUps = followUps, askedAt = 900)) }
        see(0, running)
        for (now in listOf(1_000L, 9_000L)) see(now, listed(1_000, listOf("Which order?", "And when?"), listOf("Tidy up")))
        for (now in listOf(10_000L, 19_000L)) see(now, listed(10_000, listOf("And when?")))
        assertEquals("a subagent returned after the user dismissed two lines", 1, delivered.size)
        for (now in listOf(20_000L, 29_000L)) see(now, listed(20_000, listOf("And when?"), listOf("Measure")))
        assertEquals("a new follow-up", 2, delivered.size)
    }

    @Test fun aFailureDoesNotRepeatTheQuestionAfterwards() {
        see(0, running)
        for (now in listOf(1_000L, 9_000L)) see(now, asking(1_000))
        val failed = asking(10_000) { copy(sidebarStatus = "failed") }.copy(status = "failed")
        for (now in listOf(10_000L, 19_000L)) see(now, failed)
        assertEquals("the question, then the failure", 2, delivered.size)
        for (now in listOf(20_000L, 29_000L)) see(now, asking(20_000))
        assertEquals("another subagent returned", 2, delivered.size)
    }

    @Test fun aQuestionBehindAnotherRequestStillAlertsOnceThatIsGone() {
        val guest = asking(1_000) { copy(hasGuestRequest = true) }.copy(threadId = "guest")
        val approval = asking(1_000).copy(threadId = "approval", hasPendingRequest = true, pendingRequestKind = "command_approval")
        val parent = asking(1_000).copy(threadId = "parent")
        val child = running.copy(threadId = "child", isSubagent = true, hasPendingRequest = true, pendingRequestKind = "command_approval",
            sidebar = SidebarInfo(parentThreadId = "parent", sidebarStatus = "running", childRunLive = true))
        see(0, *listOf("guest", "approval", "parent").map { running.copy(threadId = it) }.toTypedArray())
        for (now in listOf(1_000L, 9_000L)) see(now, guest, approval, parent, child)
        assertTrue(delivered.isEmpty())
        for (now in listOf(10_000L, 19_000L)) {
            see(now, *listOf("guest", "approval", "parent").map { asking(10_000).copy(threadId = it) }.toTypedArray())
        }
        assertEquals(setOf("guest", "approval", "parent"), delivered.toSet())
        assertEquals(3, delivered.size)
    }

    @Test fun aQuestionInTheCachedListIsNotRepeatedAfterAStart() {
        see(0, asking(1_000), connected = emptySet())
        for (now in listOf(2_000L, 9_000L)) see(now, asking(1_000))
        for (now in listOf(10_000L, 19_000L)) see(now, asking(10_000))
        assertTrue(delivered.isEmpty())
    }

    @Test fun anAnnouncedQuestionIsNotRepeatedAfterItWasSetAside() {
        val aside = listOf<Pair<String, ThreadListRow.() -> ThreadListRow>>(
            "snoozed" to { copy(sidebar = sidebar.copy(snoozedAt = 10_000, snoozedUntil = 20_000)) },
            "settled" to { copy(settledOverride = "settled", settledAt = 10_000) },
            "archived" to { copy(archivedAt = 10_000) },
        )
        fun each(now: Long, row: (ThreadListRow.() -> ThreadListRow) -> ThreadListRow) =
            see(now, *aside.map { (id, edit) -> row(edit).copy(threadId = id) }.toTypedArray())
        each(0) { running }
        for (now in listOf(1_000L, 9_000L)) each(now) { asking(1_000) }
        assertEquals(aside.map { it.first }.toSet(), delivered.toSet())
        assertEquals(3, delivered.size)
        each(15_000) { it(asking(1_000)) }
        for (now in listOf(30_000L, 39_000L)) each(now) { asking(30_000) }
        assertEquals("a subagent returned after the user brought it back", 3, delivered.size)
        // Asked again in the same words while the next run goes on.
        each(40_000) { running.copy(sidebar = running.sidebar.copy(inboxStatus = asking(1).sidebar.inboxStatus?.copy(askedAt = 39_900))) }
        for (now in listOf(50_000L, 59_000L)) each(now) { asking(50_000) { copy(inboxStatus = inboxStatus?.copy(askedAt = 39_900)) } }
        assertEquals("asked again", 6, delivered.size)
    }

    @Test fun aSnoozedQuestionIsNotRepeatedAfterTheSnoozeEnds() {
        fun snoozed(at: Long) = asking(at) { copy(snoozedAt = 2_000, snoozedUntil = 20_000) }
        see(0, running)
        for (now in listOf(3_000L, 15_000L)) see(now, snoozed(1_000))
        for (now in listOf(30_000L, 39_000L)) see(now, snoozed(30_000))
        assertTrue(delivered.isEmpty())
    }

    @Test fun onlyANewAskAlertsDuringASnooze() {
        fun asked(at: Long) = done(1_000).let {
            it.copy(sidebar = it.sidebar.copy(snoozedAt = 500, snoozedUntil = 90_000,
                inboxStatus = InboxStatus(asks = listOf("Which order?"), askedAt = at)))
        }
        see(0, running, running.copy(threadId = "old"))
        for (now in listOf(1_000L, 9_000L)) see(now, asked(900), asked(400).copy(threadId = "old"))
        assertEquals(listOf("root"), delivered)
    }

    @Test fun theAlertSaysWhatTheCardSays() {
        fun reason(thread: ThreadListRow) = order.arrange(listOf(thread), routes, routes.activeIds, 60_000).rows.single().stopReason()
        val asks = InboxStatus(asks = listOf("Which order?", "And when?"), followUps = listOf("clearer errors"), askedAt = 1)
        assertEquals("For you: Which order?\nFor you: And when?\nFollow-up: clearer errors", reason(done(1).says(asks)))
        assertEquals("Overdue: the import fix", reason(done(1).says(wait)))
        val later = InboxStatus.Wait("a review", 90_000)
        assertEquals("Overdue: the import fix\nFollow-up: clearer errors\nWaiting for: a review",
            reason(done(1).says(InboxStatus(waitingFor = listOf(later) + wait.waitingFor, followUps = listOf("clearer errors")))))
        val both = InboxStatus(asks = listOf("Which order?"), askedAt = 1, waitingFor = wait.waitingFor + InboxStatus.Wait("a review", 55_000))
        assertEquals("the wait that just ran out comes first", "Overdue: a review\nFor you: Which order?\nOverdue: the import fix", reason(done(1).says(both)))
        assertEquals("only an answer", "Ready for review\nWaiting for: a review", reason(done(1).says(InboxStatus(waitingFor = listOf(later)))))
        assertEquals("Ready to settle", reason(done(1).says(InboxStatus())))
        assertEquals("its agent said nothing", "Ready for review · Settle or follow up", reason(done(1)))
        assertEquals("Ready for review", reason(done(1).says(asks).copy(settledOverride = "settled", settledAt = 1)))
        assertEquals("Thread failed · Review the error", reason(done(1).says(asks).let {
            it.copy(status = "failed", sidebar = it.sidebar.copy(sidebarStatus = "failed"))
        }))
        fun planned(completedAt: Long) = reason(done(completedAt).says(wait).copy(interactionMode = "plan", hasActionablePlan = true))
        assertEquals("Plan ready for review", planned(55_000))
        assertEquals("the plan is old news", "Overdue: the import fix", planned(1))
    }

    @Test fun skipsStopsWithOutstandingInputHeldWorkOrDeliberateQuiet() {
        fun parsed(fields: String) = T3ProtocolParser.parseThreadShell(Json.parseToJsonElement("""
            {"id":"root","status":"completed","latestRunCompletedAt":"2026-01-02T03:04:05Z",$fields}
        """).jsonObject)!!.sidebar
        val stop = done(100)
        val muted = listOf(
            stop.copy(hasPendingRequest = true, pendingRequestKind = "user_only"),
            stop.copy(archivedAt = 50),
            stop.copy(settledOverride = "settled"),
            stop.copy(settledOverride = "settled", settledAt = 101),
            stop.copy(sidebar = stop.sidebar.copy(snoozedAt = 50, snoozedUntil = 500)),
            stop.copy(sidebar = parsed(""""latestRunStopRequested":true""")),
            stop.copy(sidebar = parsed(""""pendingBackgroundTasks":[{"kind":"background_task"}]""")),
            stop.copy(sidebar = parsed(""""pendingBackgroundTasks":[{"kind":"command","awaited":true}]""")),
            stop.copy(sidebar = parsed(""""latestRunBackgroundWake":true,"pendingBackgroundTasks":[{"kind":"monitor"}]""")),
        ).mapIndexed { i, t -> t.copy(threadId = i.toString()) }
        see(0, *muted.map { running.copy(threadId = it.threadId) }.toTypedArray())
        see(100, *muted.toTypedArray())
        see(20_000, *muted.toTypedArray())
        assertTrue(delivered.isEmpty())
    }
}
