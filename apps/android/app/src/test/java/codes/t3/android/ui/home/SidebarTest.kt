package codes.t3.android.ui.home

import codes.t3.android.data.SidebarInfo
import codes.t3.android.data.ThreadListRow
import codes.t3.android.protocol.SNOOZE_INDEFINITELY
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.sync.MirrorRoutes
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SidebarTest {
    private val routes = MirrorRoutes(setOf("phone", "mesh"), mapOf("phone" to "a", "mesh" to "b"))
    private val order = SidebarOrder()
    private val row = ThreadListRow(
        "phone", "root", "p", "Title", "completed", null, null, false, null, false,
        null, null, null, null, false, updatedAt = 900, createdAt = 10,
    )

    private fun arrange(vararg rows: ThreadListRow, now: Long = 1_000) =
        order.arrange(rows.toList(), routes, routes.activeIds, now)

    @Test fun desktopShelvesIgnoreMetadataWritesAndUseTheRightClockForEachSection() {
        val pinned = row.copy(pinnedAt = 25)
        val working = row.copy(status = "running")
        val settled = row.copy(settledOverride = "settled")
        val rows = arrange(
            row.copy(threadId = "earlier", updatedAt = 999, sidebar = SidebarInfo(completedAt = 15)),
            working.copy(threadId = "sent", sidebar = SidebarInfo(sentAt = 25)),
            pinned.copy(threadId = "second", sidebar = SidebarInfo(pinOrderKey = "z")),
            row.copy(threadId = "returned", sidebar = SidebarInfo(unsettledAt = 40)),
            settled.copy(threadId = "old", settledAt = 30, updatedAt = 999),
            row.copy(threadId = "later", sidebar = SidebarInfo(completedAt = 20)),
            working.copy(threadId = "queued", sidebar = SidebarInfo(requestedAt = 40)),
            row.copy(threadId = "snooze", sidebar = SidebarInfo(snoozedUntil = 1500)),
            pinned.copy(threadId = "first", pinnedAt = 10, sidebar = SidebarInfo(pinOrderKey = "a")),
            settled.copy(threadId = "new", settledAt = 50),
            row.copy(threadId = "inactive", environmentId = "disabled"),
        )
        assertEquals(
            listOf("first", "second", "returned", "later", "earlier", "sent", "queued", "snooze", "new", "old"),
            rows.listed.map { it.thread.threadId },
        )
        assertEquals(1500L, rows.nextChange)
    }

    @Test fun delegatedWorkFollowsItsListedParentAcrossLocalRouteIds() {
        val delegated = row.copy(threadId = "task", environmentId = "mesh", status = "running",
            sidebar = SidebarInfo(parentEnvironmentId = "a", parentThreadId = "root"))
        val parent = arrange(row, delegated).listed.single()
        assertEquals(listOf(delegated), parent.children)
        assertEquals(Shelf.Working, parent.shelf)
        val request = delegated.copy(hasPendingRequest = true, pendingRequestKind = "user_only")
        val waiting = arrange(row, request)
        assertTrue(waiting.listed.single().childRequest)
        assertEquals(Shelf.Active, waiting.listed.single().shelf)
        assertEquals(request, waiting.attention.single().thread)
        val done = request.copy(status = "completed", sidebar = request.sidebar.copy(childRunLive = false))
        assertTrue(arrange(row, done).attention.isEmpty())
        assertEquals(done, arrange(row.copy(archivedAt = 70), done).listed.single().thread)
        val moved = row.copy(sidebar = SidebarInfo(continuedEnvironmentId = "b", continuedThreadId = "task"))
        assertEquals(moved, arrange(moved).listed.single().thread)
        assertEquals("task", arrange(moved, done.copy(sidebar = SidebarInfo())).listed.single().thread.threadId)
    }

    @Test fun continuationsStayInWorkingButQuestionsReturnImmediatelyAndWakeOnlyWhenNew() {
        val running = row.copy(status = "running")
        arrange(running)
        assertEquals(3_000L, arrange(row).nextChange)
        assertEquals(Shelf.Working, arrange(running, now = 2_500).listed.single().shelf)
        assertEquals(Shelf.Working, arrange(row, now = 3_000).listed.single().shelf)
        val returned = arrange(row, now = 5_000).listed.single()
        assertEquals(Shelf.Active, returned.shelf)
        assertEquals(5_000L, returned.timestamp)
        val question = running.copy(hasPendingRequest = true, pendingRequestKind = "user_input",
            sidebar = SidebarInfo(snoozedAt = 20, snoozedUntil = 2_000, questionAt = 20))
        assertEquals(Shelf.Snoozed, arrange(question).listed.single().shelf)
        val fresh = question.copy(sidebar = question.sidebar.copy(questionAt = 21))
        assertEquals(Shelf.Active, arrange(fresh).listed.single().shelf)
        assertEquals(Shelf.Active, arrange(question, now = 2_000).listed.single().shelf)
    }

    @Test fun onlyAnIdlePlanInPlanModeNeedsAttentionAndRunlessRowsRemainActive() {
        val proposal = row.copy(hasActionablePlan = true)
        val planning = proposal.copy(interactionMode = "plan")
        assertTrue(planning.needsAttention())
        assertTrue(!proposal.needsAttention() && !planning.copy(status = "running").needsAttention())
        val projection = T3ProtocolParser.parseThreadShell(Json.parseToJsonElement("""{"id":"root"}""").jsonObject)!!
        assertEquals(Shelf.Active, arrange(row.copy(status = "idle", sidebar = projection.sidebar)).listed.single().shelf)
    }

    @Test fun grandchildRequestsRemainDirectlyReachableAndDisabledServersKeepTheirCachedThreads() {
        val child = row.copy(threadId = "child", sidebar = SidebarInfo(parentEnvironmentId = "a", parentThreadId = "root"))
        val question = row.copy(threadId = "nested", isSubagent = true, status = "waiting",
            sidebar = SidebarInfo(parentThreadId = "child", childRunLive = true),
            hasPendingRequest = true, pendingRequestKind = "user_only")
        val archivedServer = row.copy(environmentId = "disabled")
        val sidebar = arrange(row, child, question, archivedServer)
        assertEquals(listOf(question, child), sidebar.listed.single().children)
        assertEquals(listOf(archivedServer), sidebar.offline)
    }

    @Test fun workingUsesSendTimeOnlyForOlderServersMissingAuthorship() {
        fun parsed(authorship: String) = T3ProtocolParser.parseThreadShell(Json.parseToJsonElement("""
            {"id":"task","latestRunRequestedAt":"2026-01-02T03:04:05Z","status":"running"$authorship}
        """).jsonObject)!!.sidebar
        assertEquals(parsed("").requestedAt, parsed("").sentAt)
        assertEquals(null, parsed(""","latestUserAuthoredMessageAt":null""").sentAt)
    }

    @Test fun workingPutsTheThreadUnseenForLongestFirstAndCountsItsSideChats() {
        val working = row.copy(status = "running")
        fun seen(id: String, at: Long?, sentAt: Long = 0) =
            working.copy(threadId = id, lastVisitedAt = at, sidebar = SidebarInfo(sentAt = sentAt))
        fun child(id: String, parent: String, sideChat: Boolean) = row.copy(threadId = id, isSubagent = true,
            lastVisitedAt = 900, sidebar = SidebarInfo(parentThreadId = parent, sideChat = sideChat, childRunLive = false))
        val rows = arrange(
            seen("opened", 800), seen("older server", null, sentAt = 50), seen("neglected", 100),
            seen("side chat seen", 50), child("chat", "side chat seen", sideChat = true),
            seen("subagent only", 200), child("agent", "subagent only", sideChat = false),
            seen("marked", 0), child("chat before mark", "marked", sideChat = true),
            // A side chat marked unread says nothing about when the user looked.
            seen("no visit", null, sentAt = 40),
            child("marked chat", "no visit", sideChat = true).copy(lastVisitedAt = 0),
        )
        assertEquals(
            listOf("marked", "neglected", "subagent only", "opened", "side chat seen", "older server", "no visit"),
            rows.listed.map { it.thread.threadId },
        )
        assertEquals("marked", rows.listed.single { it.markedUnread }.thread.threadId)
    }

    @Test fun aThreadNobodyOpenedIsNotSeenUntilItsSideChatIs() {
        fun parsed(opens: String) = T3ProtocolParser.parseThreadShell(
            Json.parseToJsonElement("""{"id":"root","opens":$opens}""").jsonObject,
        )!!.sidebar.neverOpened
        assertEquals(true, parsed("""{"openedAt":0,"score":0,"picks":[]}"""))
        assertEquals(false, parsed("""{"openedAt":5,"score":1,"picks":[]}"""))
        // Older than open tracking, or from an older server.
        assertEquals(null, parsed("null"))
        val launched = row.copy(status = "running", lastVisitedAt = 50, sidebar = SidebarInfo(neverOpened = true))
        assertTrue(arrange(launched).listed.single().neverOpened)
        val chat = row.copy(threadId = "chat", isSubagent = true, lastVisitedAt = 60,
            sidebar = SidebarInfo(parentThreadId = "root", sideChat = true))
        assertTrue(!arrange(launched, chat).listed.single().neverOpened)
    }

    @Test fun markUnreadNeedsAFinishedRunOrAServerThatTakesWorkingThreads() {
        fun can(thread: ThreadListRow) = arrange(thread).listed.single().let { r ->
            listOf(true, false).map(r::canMarkUnread)
        }
        assertEquals(listOf(true, false), can(row.copy(status = "running", sidebar = SidebarInfo(requestedAt = 20))))
        assertEquals("before the first run", listOf(false, false), can(row.copy(status = "running")))
        assertEquals(listOf(true, true), can(row.copy(sidebar = SidebarInfo(completedAt = 20))))
        assertEquals(listOf(false, false), can(row.copy(status = "interrupted", sidebar = SidebarInfo(completedAt = 20))))
        assertEquals("Seen just now", lastSeenLabel(1_000, 500))
        assertEquals("Seen 59m ago", lastSeenLabel(0, 3_599_999))
        assertEquals("Seen 3h ago", lastSeenLabel(0, 3 * 3_600_000L))
    }

    @Test fun anIndefiniteSnoozeStaysOnTheShelfAfterDatedOnesAndNeverSchedulesAWakeInThePast() {
        val forever = row.copy(threadId = "forever", sidebar = SidebarInfo(snoozedAt = 900, snoozedUntil = SNOOZE_INDEFINITELY))
        val dated = row.copy(threadId = "dated", sidebar = SidebarInfo(snoozedAt = 900, snoozedUntil = 2_000))
        val before = arrange(forever, dated)
        assertEquals(listOf("dated", "forever"), before.listed.map { it.thread.threadId })
        assertEquals(2_000L, before.nextChange)
        val after = arrange(forever, dated, now = 2_000)
        assertEquals(listOf(Shelf.Active, Shelf.Snoozed), after.listed.map { it.shelf })
        assertEquals(SNOOZE_INDEFINITELY, after.nextChange)
    }

    @Test fun snoozingIsBlockedOnlyByWhatWouldWakeTheThreadOrIsWaitingToStart() {
        val now = 10_000_000L
        fun can(thread: ThreadListRow, vararg others: ThreadListRow) =
            arrange(thread, *others, now = now).rows.first { it.thread == thread }.canSnooze(now)
        assertTrue(can(row))
        assertTrue(can(row.copy(status = "running")))
        for (status in listOf("preparing", "queued", "starting")) assertTrue(status, !can(row.copy(status = status)))
        fun asks(kind: String) = row.copy(hasPendingRequest = true, pendingRequestKind = kind)
        assertTrue(can(asks("user_input")) && can(asks("user_only")))
        assertTrue(!can(asks("command_approval")) && !can(asks("auth_refresh")))
        assertTrue(!can(row.copy(sidebar = SidebarInfo(hasGuestRequest = true))))
        val child = row.copy(threadId = "child", isSubagent = true, status = "waiting", hasPendingRequest = true,
            pendingRequestKind = "command_approval", sidebar = SidebarInfo(parentThreadId = "root", childRunLive = true))
        assertTrue(!can(row, child))

        val steered = row.copy(status = "running", sidebar = SidebarInfo(
            requestedAt = now - 90_000, sentAt = now - 1_000, activityAt = now - 1_000))
        assertTrue(!can(steered))
        assertTrue(can(steered.copy(sidebar = steered.sidebar.copy(requestedAt = now - 1_000))))
        assertTrue("run started", can(steered.copy(sidebar = steered.sidebar.copy(activityAt = now - 500))))
        assertTrue("grace passed", can(steered.copy(sidebar = SidebarInfo(
            requestedAt = now - 900_000, sentAt = now - 121_000, activityAt = now - 121_000))))
    }
}
