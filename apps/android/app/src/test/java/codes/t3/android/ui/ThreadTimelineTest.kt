package codes.t3.android.ui

import codes.t3.android.data.OutboxEntity
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.ThreadItemEntity
import codes.t3.android.data.mergeMessage
import codes.t3.android.ui.thread.TimelineDisplayEntry
import codes.t3.android.ui.thread.groupTimelineItems
import codes.t3.android.ui.thread.indexOfHistoryAnchor
import org.junit.Assert.assertEquals
import org.junit.Test

class ThreadTimelineTest {
    private val fallback = ThreadItemEntity(
        "env", "thread", "msg:msg:one", 0, "user_message", "user", null,
        "Again", null, false, null, 1, 1,
    )

    @Test
    fun liveTurnKeepsItsOrdinalAndUsesTheMessageBodyInEitherOrder() {
        val turn = fallback.copy(ordinal = 10, text = "", status = "completed")
        val expected = turn.copy(text = fallback.text)
        assertEquals(expected, turn.mergeMessage(fallback, isFallback = false))
        assertEquals(expected, fallback.mergeMessage(turn, isFallback = true))
        assertEquals(expected, fallback.mergeMessage(expected, isFallback = true))
        val revised = expected.copy(text = "Revised")
        assertEquals(revised, revised.mergeMessage(expected, isFallback = false))
        assertEquals(revised, fallback.mergeMessage(revised, isFallback = true))
    }

    @Test
    fun replayCannotRestoreAWithdrawnAssistantReply() {
        val echo = fallback.copy(type = "assistant_message", role = "assistant")
        val withdrawn = echo.copy(ordinal = 2, text = "", status = "cancelled")
        assertEquals(withdrawn, withdrawn.mergeMessage(echo, isFallback = false))
        assertEquals(withdrawn, echo.mergeMessage(withdrawn, isFallback = true))
        assertEquals(emptyList<TimelineDisplayEntry>(), groupTimelineItems(listOf(withdrawn)).entries)
    }

    @Test
    fun subagentReportsStaySeparateFromAdjacentWork() {
        val command = fallback.copy(type = "command_execution", itemId = "command")
        val report = fallback.copy(type = "subagent", itemId = "report")
        val timeline = groupTimelineItems(listOf(command, report))
        assertEquals(TimelineDisplayEntry.Single(report), timeline.entries.last())
    }

    @Test
    fun queuedEditsReplaceOlderEchoesUntilTheAuthoritativeTurnArrives() {
        val edited = fallback.copy(text = "Edited", updatedAt = 2)
        assertEquals(edited, edited.mergeMessage(fallback, isFallback = true))
        assertEquals(edited, fallback.mergeMessage(edited, isFallback = true))
        val turn = fallback.copy(status = "completed", ordinal = 12)
        assertEquals(turn, edited.mergeMessage(turn, isFallback = true))
    }

    @Test
    fun aLongRunIsSplitAndOnlyTheActiveQuestionGetsAForm() {
        val work = List(75) { fallback.copy(itemId = "work$it", type = "command_execution") }
        val question = fallback.copy(itemId = "item", type = "user_input_request")
        val request = PendingRequestEntity(
            "env", "thread", "req", "user_input", "Question", null, null,
            """{"id":"item","requestId":"req","questions":[{"id":"q","question":"Which?"}]}""", "pending", 1,
        )
        val timeline = groupTimelineItems(work + question, listOf(request))
        val groups = timeline.entries.filterIsInstance<TimelineDisplayEntry.WorkGroup>()
        assertEquals(work, groups.flatMap { it.items })
        assertEquals(7, groups.size)
        assertEquals(groups, timeline.entries)
        assertEquals(listOf(request), timeline.pendingRequests)
        assertEquals(question, (groupTimelineItems(work + question).entries.last() as TimelineDisplayEntry.Single).item)
    }

    @Test
    fun keepsTheVisibleWorkStepWhenAPrependChangesTheGroupBoundaries() {
        val work = List(100) { fallback.copy(itemId = "cmd-$it", type = "command_execution") }
        val anchor = groupTimelineItems(work.drop(75)).entries.first().key
        val entries = groupTimelineItems(work).entries
        assertEquals(6, entries.indexOfHistoryAnchor(anchor))
        assertEquals(-1, entries.indexOfHistoryAnchor("missing"))
    }

    @Test
    fun legacyEchoAndQueuedSendCollapseByMessageIdInEitherOrder() {
        val oldTurn = fallback.copy(itemId = "turn-item:message:msg%3Aone", ordinal = 10, text = "")
        val repeated = fallback.copy(itemId = "msg:msg:two")
        val pending = OutboxEntity(
            "cmd", "env", "thread", "msg:one", "Again", "start_immediately", null, null,
        )
        val unsent = pending.copy(commandId = "other", messageId = "msg:three", status = "failed")
        for (pair in listOf(listOf(fallback, oldTurn), listOf(oldTurn, fallback))) {
            val timeline = groupTimelineItems(pair + repeated)
            assertEquals(2, timeline.entries.size)
            assertEquals("Again", (timeline.entries.first() as TimelineDisplayEntry.Single).item.text)
            assertEquals(listOf(unsent), timeline.unconfirmed(listOf(pending, unsent)))
        }
    }
}
