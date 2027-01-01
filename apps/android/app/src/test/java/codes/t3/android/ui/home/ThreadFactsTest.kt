package codes.t3.android.ui.home

import codes.t3.android.data.SidebarInfo
import codes.t3.android.data.ThreadListRow
import codes.t3.android.protocol.HeldWork
import codes.t3.android.protocol.InboxLine
import codes.t3.android.protocol.InboxStatus
import codes.t3.android.sync.MirrorRoutes
import codes.t3.android.ui.home.ThreadFact.Kind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ThreadFactsTest {
    private val routes = MirrorRoutes(setOf("phone", "mesh"), mapOf("phone" to "a", "mesh" to "b"))
    private val order = SidebarOrder()
    private val row = ThreadListRow(
        "phone", "root", "p", "Title", "completed", null, null, false, null, false,
        null, null, null, null, false, updatedAt = 900, createdAt = 10,
    )

    private fun arrange(vararg rows: ThreadListRow, now: Long = 1_000) =
        order.arrange(rows.toList(), routes, routes.activeIds, now)

    private fun ThreadListRow.says(status: InboxStatus?, held: HeldWork? = null, sentAt: Long? = null, requestedAt: Long? = null) =
        copy(sidebar = SidebarInfo(inboxStatus = status, heldWork = held, sentAt = sentAt, requestedAt = requestedAt,
            sidebarStatus = if (held == null) null else "idle"))

    private fun lines(thread: ThreadListRow, now: Long = 1_000) = arrange(thread, now = now).rows.single().facts.map { it.text }

    private val report = InboxStatus(
        asks = listOf("Which problems first?"),
        waitingFor = listOf(InboxStatus.Wait("the import fix", 2_000), InboxStatus.Wait("a server", 500)),
        followUps = listOf("clearer errors"),
        askedAt = 700,
    )

    @Test fun eachFactGetsItsOwnLineInOrderAndAMissedWaitIsOverdue() {
        assertEquals(
            listOf(
                ThreadFact(Kind.Ask, "For you: Which problems first?"),
                ThreadFact(Kind.Waiting, "Waiting for 2 agents and 4 pull requests"),
                ThreadFact(Kind.Waiting, "Waiting for: npm test"),
                ThreadFact(Kind.Waiting, "Waiting for: the import fix"),
                ThreadFact(Kind.Overdue, "Overdue: a server"),
                ThreadFact(Kind.FollowUp, "Follow-up: clearer errors"),
            ),
            arrange(row.says(report, HeldWork(2, 4, listOf("npm test")))).rows.single().facts,
        )
        assertEquals("a running thread doesn't wait", listOf("For you: Which problems first?", "Follow-up: clearer errors"),
            lines(row.copy(status = "running").says(report)))
    }

    @Test fun aPendingQuestionShowsItsLinesBeforeTheRecordedAsks() {
        // The agent recorded one of the questions too, which adds nothing to the card.
        val asked = row.says(report.copy(asks = listOf("Which region?", "Which problems first?"), waitingFor = emptyList(), followUps = emptyList()))
        val question = asked.copy(hasPendingRequest = true, pendingRequestKind = "user_input",
            sidebar = asked.sidebar.copy(questions = listOf("Which region?", "Keep the old data?"), questionAt = 800))
        val card = arrange(question).rows.single()
        assertEquals(listOf("Which region?", "Keep the old data?", "Which problems first?").map { ThreadFact(Kind.Ask, "For you: $it") }, card.facts)
        assertEquals("the question's own time places it", 800L, card.timestamp)
    }

    @Test fun onlyTheAgentsOwnQuestionsAndFollowUpsCanBeDismissed() {
        val thread = row.says(report.copy(asks = listOf("Which region?", "Which problems first?")))
            .let { it.copy(sidebar = it.sidebar.copy(questions = listOf("Which region?"))) }
        val lines = arrange(thread).rows.single().facts.map { it.text to thread.dismissibleLine(it) }
        assertEquals(
            listOf(
                "For you: Which region?" to null,
                "For you: Which problems first?" to InboxLine(InboxLine.Kind.Ask, "Which problems first?"),
                "Waiting for: the import fix" to null,
                "Overdue: a server" to null,
                "Follow-up: clearer errors" to InboxLine(InboxLine.Kind.FollowUp, "clearer errors"),
            ),
            lines,
        )
    }

    @Test fun workT3CodeSeesIsCountedOrNamedEvenWithoutAReport() {
        fun held(agents: Int = 0, pullRequests: Int = 0, vararg tasks: String) =
            lines(row.says(null, HeldWork(agents, pullRequests, tasks.toList())))
        assertEquals(listOf("Waiting for 1 agent"), held(agents = 1))
        assertEquals(listOf("Waiting for 1 pull request"), held(pullRequests = 1))
        assertEquals(listOf("Waiting for: a", "Waiting for: b", "Waiting for: c"), held(0, 0, "a", "b", "c"))
        assertEquals(listOf("Waiting for 4 background tasks"), held(0, 0, "a", "b", "c", "d"))
        assertEquals(listOf("Waiting for 1 background task"), held(0, 0, ""))
    }

    @Test fun onlyAReportedFinishedThreadWithNothingElseToSayIsReadyToSettle() {
        val done = row.says(InboxStatus())
        assertEquals(listOf(ThreadFact(Kind.Ready, "Ready to settle")), arrange(done).rows.single().facts)
        assertEquals("an older server reports nothing", emptyList<String>(), lines(row))
        assertEquals(emptyList<String>(), lines(done.copy(status = "failed")))
        assertEquals(emptyList<String>(), lines(done.copy(hasPendingRequest = true, pendingRequestKind = "user_input")))
        assertEquals("settled threads keep their short card", emptyList<String>(), lines(done.copy(settledOverride = "settled")))
    }

    @Test fun asksJoinNeedsYouByHowLongTheyHaveWaitedUnlessSetAside() {
        fun asks(id: String, at: Long) = row.copy(threadId = id).says(InboxStatus(asks = listOf("Which one?"), askedAt = at))
        fun question(id: String, at: Long) = row.copy(threadId = id, hasPendingRequest = true,
            pendingRequestKind = "command_approval", sidebar = SidebarInfo(questionAt = at))
        val sidebar = arrange(
            asks("lately", 500), question("middle", 300), asks("long-ago", 100).copy(pinnedAt = 5),
            asks("busy", 600).copy(status = "running"),
            asks("settled", 50).copy(settledOverride = "settled"),
            asks("snoozed", 50).let { it.copy(sidebar = it.sidebar.copy(snoozedAt = 900, snoozedUntil = 2_000)) },
        )
        val needsYou = listOf("long-ago", "middle", "lately", "busy")
        assertEquals(needsYou, sidebar.listed.filter { it.shelf == Shelf.NeedsYou }.map { it.thread.threadId })
        assertEquals(needsYou, sidebar.attention.map { it.thread.threadId })
        assertEquals(NeedsYou.Need.Answer, sidebar.needsYou(open = row.copy(threadId = "lately").key).need)
    }

    @Test fun anAskEndsWorkingAtOnceWithoutTheContinuationGrace() {
        arrange(row.copy(status = "running"))
        val asked = arrange(row.says(InboxStatus(asks = listOf("Which one?"), askedAt = 1_000)))
        assertEquals(Shelf.NeedsYou, asked.listed.single().shelf)
        assertEquals(null, asked.nextChange)
    }

    @Test fun anOpenWaitStaysInWorkingUntilItsTimeThenReturnsToTheTopOfTheInbox() {
        val waiting = row.says(InboxStatus(waitingFor = listOf(InboxStatus.Wait("its turn", 90_000), InboxStatus.Wait("a fix", 50_000))))
        val other = row.copy(threadId = "other", sidebar = SidebarInfo(completedAt = 60_000))
        fun shelf(now: Long) = arrange(waiting, other, now = now).let { it.listed.map { row -> row.shelf to row.thread.threadId } to it.nextChange }
        assertEquals(listOf(Shelf.Active to "other", Shelf.Working to "root") to 50_000L, shelf(1_000))
        assertEquals("grace for a continuation", Shelf.Working to "root", shelf(50_000).first.last())
        assertEquals("the first one overdue is enough", listOf(Shelf.Active to "other", Shelf.Active to "root") to 90_000L, shelf(52_000))
        assertEquals(listOf("Overdue: its turn", "Overdue: a fix"), lines(waiting, now = 92_000))
        assertEquals("a pinned card turns overdue on time", 50_000L, arrange(waiting.copy(pinnedAt = 5)).nextChange)
        assertEquals("a restarted app sorts it by its deadline", listOf("other", "root"), SidebarOrder()
            .arrange(listOf(waiting, other), routes, routes.activeIds, 52_000).listed.map { it.thread.threadId })
        assertEquals(listOf("root", "other"), SidebarOrder().arrange(listOf(waiting, other.copy(sidebar = SidebarInfo(completedAt = 45_000))),
            routes, routes.activeIds, 52_000).listed.map { it.thread.threadId })
        assertEquals("overdue while its subagents work", Shelf.Active, SidebarOrder().arrange(listOf(waiting.copy(sidebar =
            waiting.sidebar.copy(sidebarStatus = "idle"))), routes, routes.activeIds, 52_000).listed.single().shelf)
        assertEquals("a failed thread comes back", Shelf.Active, SidebarOrder()
            .arrange(listOf(waiting.copy(status = "failed")), routes, routes.activeIds, 1_000).listed.single().shelf)
    }

    @Test fun followUpsStayInTheInboxUnlessTheThreadRunsOnTheUsersMessage() {
        val offer = InboxStatus(waitingFor = listOf(InboxStatus.Wait("a fix", 50_000)), followUps = listOf("clearer errors"))
        fun shelf(thread: ThreadListRow) = SidebarOrder().arrange(listOf(thread), routes, routes.activeIds, 1_000).listed.single().shelf
        assertEquals(Shelf.Active, shelf(row.says(offer)))
        assertEquals(Shelf.Active, shelf(row.says(offer, HeldWork(agents = 1))))
        val running = row.copy(status = "running")
        assertEquals(Shelf.Working, shelf(running.says(offer, sentAt = 500, requestedAt = 500)))
        assertEquals("a wake", Shelf.Active, shelf(running.says(offer, sentAt = 400, requestedAt = 500)))
        assertEquals("another agent's message", Shelf.Active, shelf(running.says(offer, requestedAt = 500)))
    }

    @Test fun aWaitHidesNothingMeantForTheUser() {
        val wait = InboxStatus(waitingFor = listOf(InboxStatus.Wait("a fix", 50_000)))
        fun shelf(thread: ThreadListRow) = SidebarOrder().arrange(listOf(thread), routes, routes.activeIds, 1_000).listed.single().shelf
        fun info(edit: SidebarInfo.() -> SidebarInfo) = row.copy(lastVisitedAt = 100, sidebar = SidebarInfo(inboxStatus = wait, completedAt = 200).edit())
        assertEquals(Shelf.Working, shelf(info { this }))
        assertEquals("a guest's message", Shelf.Active, shelf(info { copy(hasGuestRequest = true) }))
        assertEquals("a plan", Shelf.Active, shelf(info { this }.copy(interactionMode = "plan", hasActionablePlan = true)))
        val answered = info { copy(answeredAt = 180) }
        assertEquals("an answer not read yet, and a wake since", Shelf.Active, shelf(answered))
        assertEquals("and a wake under way", Shelf.Active, shelf(answered.copy(status = "running")))
        assertEquals("and subagents at work", Shelf.Active,
            shelf(answered.copy(sidebar = answered.sidebar.copy(sidebarStatus = "idle"))))
        assertEquals(Shelf.Working, shelf(answered.copy(lastVisitedAt = 200)))
        assertEquals("a new ask ends a snooze", Shelf.NeedsYou, shelf(row.copy(sidebar = SidebarInfo(
            inboxStatus = InboxStatus(asks = listOf("Which one?"), askedAt = 950), snoozedAt = 900, snoozedUntil = 2_000))))
    }

    @Test fun nothingIsReadyToSettleWhileItWantsTheUser() {
        val done = row.says(InboxStatus())
        assertEquals(emptyList<String>(), lines(done.copy(sidebar = done.sidebar.copy(hasGuestRequest = true))))
        assertEquals(emptyList<String>(), lines(done.copy(interactionMode = "plan", hasActionablePlan = true)))
    }

    @Test fun newsIsAnyRunThatEndedSinceTheLastVisitUnlessItWasStopped() {
        fun unread(thread: ThreadListRow) = arrange(thread).rows.single().unread
        val news = row.copy(lastVisitedAt = 100, sidebar = SidebarInfo(completedAt = 200, sidebarStatus = "completed"))
        assertTrue(unread(news))
        assertTrue("news in a waiting thread", unread(news.copy(sidebar = news.sidebar.copy(sidebarStatus = "idle"))))
        assertTrue(!unread(news.copy(lastVisitedAt = 200)) && !unread(news.copy(lastVisitedAt = null)))
        assertTrue(!unread(news.copy(status = "interrupted", sidebar = news.sidebar.copy(sidebarStatus = "idle"))))
        assertTrue(!unread(news.copy(status = "running", sidebar = news.sidebar.copy(sidebarStatus = "running"))))
    }
}
