package codes.t3.android.ui.home

import codes.t3.android.data.ProjectEntity
import codes.t3.android.data.SidebarInfo
import codes.t3.android.data.ThreadListRow
import codes.t3.android.protocol.SNOOZE_INDEFINITELY
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.sync.MirrorRoutes
import codes.t3.android.ui.newthread.projectPreview
import codes.t3.android.ui.newthread.projectsForNewThread
import codes.t3.android.ui.thread.SettleUndo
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

    @Test fun newThreadShowsPinnedThenRecentlyActiveProjectsOnTheSelectedServer() {
        val sidebar = arrange(
            row.copy(threadId = "old", projectId = "A", sidebar = SidebarInfo(activityAt = 10)),
            row.copy(threadId = "recent", projectId = "T3", updatedAt = 50, settledOverride = "settled"),
            row.copy(threadId = "older", projectId = "T3", updatedAt = 5),
            row.copy(threadId = "elsewhere", projectId = "B", environmentId = "mesh"),
            row.copy(threadId = "archived", projectId = "C", archivedAt = 800),
        )
        fun project(id: String) = ProjectEntity("phone", id, id, "/$id", null, null, null, null, 0)
        val projects = listOf(
            project("pinned").copy(pinnedAt = 1), project("A"), project("B"), project("C"),
            project("T3"), project("archived").copy(archivedAt = 5), project("other").copy(environmentId = "mesh"),
        )
        assertEquals(
            listOf("pinned", "T3", "A", "B", "C"),
            projects.projectsForNewThread("phone", sidebar.projectActivity("phone")).map { it.projectId },
        )
    }

    @Test fun theCollapsedPickerMakesRoomForAnOlderSelection() {
        val projects = (1..6).map { ProjectEntity("phone", "p$it", "Project $it", "/$it", null, null, null, null, 0) }
        assertEquals(projects.take(5), projects.projectPreview(projects.first()))
        assertEquals(projects.take(4) + projects.last(), projects.projectPreview(projects.last()))
    }

    @Test fun undoOnlyRestoresAnEffectiveSnooze() {
        fun restoredUntil(thread: ThreadListRow): Long? {
            val shelf = arrange(thread).listed.single().shelf
            return SettleUndo(thread.key, false, thread.sidebar, shelf).sidebar.snoozedUntil
        }
        val snoozed = row.copy(sidebar = SidebarInfo(snoozedAt = 100, snoozedUntil = SNOOZE_INDEFINITELY))
        assertEquals(SNOOZE_INDEFINITELY, restoredUntil(snoozed))
        assertEquals(null, restoredUntil(snoozed.copy(
            status = "failed", sidebar = snoozed.sidebar.copy(completedAt = 300),
        )))
        assertEquals(null, restoredUntil(snoozed.copy(
            hasPendingRequest = true, pendingRequestKind = "user_input", sidebar = snoozed.sidebar.copy(questionAt = 300),
        )))
    }

    @Test fun aWakeDuringTheUndoWindowKeepsTheThreadVisible() {
        val before = SidebarInfo(snoozedAt = 100, snoozedUntil = 2_000)
        fun restore(latest: ThreadListRow, now: Long = 1_000) =
            arrange(latest).listed.single().snoozeToRestore(before, now)
        assertEquals(2_000L, restore(row))
        assertEquals(null, restore(row, 2_000))
        val question = row.copy(hasPendingRequest = true, pendingRequestKind = "user_input")
        assertEquals(2_000L, restore(question.copy(sidebar = SidebarInfo(questionAt = 90))))
        assertEquals(null, restore(question.copy(sidebar = SidebarInfo(questionAt = 300))))
        assertEquals(null, restore(row.copy(status = "failed", sidebar = SidebarInfo(completedAt = 300))))
    }

    @Test fun aFailureThatWokeTheThreadEarlyKeepsItsBadgeAfterTheScheduledWake() {
        val failed = row.copy(status = "failed", sidebar = SidebarInfo(snoozedAt = 100, snoozedUntil = 500, completedAt = 300))
        assertEquals(false, failed.hasUnseenScheduledWake(600))
        val reminded = failed.copy(sidebar = failed.sidebar.copy(completedAt = 50))
        assertTrue(reminded.hasUnseenScheduledWake(600))
        assertEquals(false, reminded.copy(lastVisitedAt = 550).hasUnseenScheduledWake(600))
    }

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
        assertEquals(Shelf.NeedsYou, waiting.listed.single().shelf)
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
        assertEquals(Shelf.NeedsYou, arrange(fresh).listed.single().shelf)
        assertEquals(Shelf.NeedsYou, arrange(question, now = 2_000).listed.single().shelf)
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

    @Test fun needsYouListsSuggestionsByOrderThenTheLongestWaitAndTakesThreadsFromEveryOtherShelf() {
        fun suggested(order: Int) = SidebarInfo(suggestionJson = T3ProtocolParser.parseThreadShell(Json.parseToJsonElement("""
            {"id":"root","suggestion":{"id":"s$order","headline":"Merge it?","reason":"Checks passed.","order":$order,
            "drafts":[{"label":"Merge","text":"Merge it."}],"createdAt":"2026-01-01T00:00:00.000Z","later":"field"}}
        """).jsonObject)!!.sidebar.suggestionJson)
        fun asks(id: String, at: Long) = row.copy(threadId = id, hasPendingRequest = true,
            pendingRequestKind = "user_input", sidebar = SidebarInfo(questionAt = at))
        val sidebar = arrange(
            row.copy(threadId = "quiet"),
            asks("lately", 500),
            row.copy(threadId = "second", sidebar = suggested(2), hasPendingRequest = true, pendingRequestKind = "command_approval"),
            asks("long-ago", 100),
            row.copy(threadId = "pinned-first", pinnedAt = 5, sidebar = suggested(1)),
            row.copy(threadId = "settled", settledOverride = "settled", sidebar = suggested(3)),
            row.copy(threadId = "snoozed", sidebar = suggested(4).copy(snoozedAt = 900, snoozedUntil = 2_000)),
        )
        val needsYou = sidebar.listed.filter { it.shelf == Shelf.NeedsYou }.map { it.thread.threadId }
        assertEquals(listOf("pinned-first", "second", "long-ago", "lately"), needsYou)
        assertEquals("needs you comes first", needsYou, sidebar.listed.take(4).map { it.thread.threadId })
        val first = sidebar.listed.first()
        assertEquals("suggestion:s1:0", first.suggestion!!.messageId(0))
        assertEquals("second", sidebar.needsYou(open = first.thread.key).next!!.key.threadId)
        assertEquals("a snoozed thread keeps its suggestion out of sight", null,
            sidebar.needsYou(open = row.copy(threadId = "snoozed").key).need)
        assertEquals(NeedsYou(NeedsYou.Need.Suggestion, next = null),
            arrange(row.copy(sidebar = suggested(1))).needsYou(open = row.key))
    }
}
