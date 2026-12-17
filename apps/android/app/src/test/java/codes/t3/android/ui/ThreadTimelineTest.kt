package codes.t3.android.ui

import codes.t3.android.data.OutboxEntity
import codes.t3.android.data.ThreadItemEntity
import codes.t3.android.data.mergeUserMessage
import codes.t3.android.ui.thread.TimelineDisplayEntry
import codes.t3.android.ui.thread.groupTimelineItems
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
        assertEquals(expected, turn.mergeUserMessage(fallback, isFallback = false))
        assertEquals(expected, fallback.mergeUserMessage(turn, isFallback = true))
        assertEquals(expected, fallback.mergeUserMessage(expected, isFallback = true))
        val revised = expected.copy(text = "Revised")
        assertEquals(revised, revised.mergeUserMessage(expected, isFallback = false))
        assertEquals(revised, fallback.mergeUserMessage(revised, isFallback = true))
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
