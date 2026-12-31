package codes.t3.android.ui.thread

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.unit.dp
import codes.t3.android.R
import codes.t3.android.data.OutboxEntity
import codes.t3.android.protocol.ThreadSuggestion
import codes.t3.android.protocol.ThreadSuggestion.Draft
import codes.t3.android.protocol.SuggestionHistory
import codes.t3.android.ui.home.NeedsYou.Need
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class ThreadSuggestionCardTest {
    @get:Rule val compose = createComposeRule()

    private val long = "Hold it back until someone has read every word of it.\n".repeat(8)
    private val sent = mutableListOf<Int>()
    private val edited = mutableListOf<String>()
    private var hasDraft by mutableStateOf(false)
    private var waitsFor by mutableStateOf<Int?>(null)

    private fun show(vararg drafts: Draft, recommended: String? = null) = compose.setContent {
        ThreadSuggestionCard(
            suggestion = ThreadSuggestion("s1", "Launch?", "It works.", drafts.toList(), 1,
                recommendation = recommended?.let { "Wait a week." }, recommendedDraft = recommended),
            enabled = true,
            waitsFor = waitsFor,
            hasDraft = hasDraft,
            onSend = { sent.add(it) },
            onEdit = { edited.add(it) },
            onDismiss = {},
            onDiscuss = { error("No watcher for this suggestion") },
        )
    }

    @Test fun watcherDiscussionIsSeparateFromSendingAndStillAvailableAfterDismissal() {
        val card = ThreadSuggestion("s1", "Check the results?", "Downloads are faster.",
            listOf(Draft("Review", "Review the timings.")), 1, watcherThreadId = "overview")
        val discussed = mutableListOf<String?>()
        var dismissed by mutableStateOf(false)
        val discuss: (ThreadSuggestion) -> Unit = { discussed.add(it.watcherThreadId) }
        compose.setContent {
            if (dismissed) SuggestionHistoryRow(SuggestionHistory(card, "dismissed"), discuss)
            else ThreadSuggestionCard(card, true, null, false, { sent.add(it) }, { edited.add(it) },
                { dismissed = true }, discuss)
        }
        compose.onNodeWithText("Messages here go to this thread’s agent.").assertIsDisplayed()
        compose.onNodeWithText("Discuss with watcher").performClick()
        compose.onNodeWithContentDescription("Dismiss suggestion").performClick()
        compose.onNodeWithText("Watcher suggestion · Dismissed").assertIsDisplayed()
        compose.onNodeWithText("Suggested messages").performClick()
        compose.onNodeWithText("Review the timings.").assertIsDisplayed()
        compose.onNodeWithText("Discuss with watcher").performClick()
        assertEquals(listOf("overview", "overview"), discussed)
        assertEquals(0, sent.size + edited.size)
    }

    @Test fun aLongDraftThatIsNotRecommendedIsReadBeforeItCanBeSent() {
        show(Draft("Wait", long), Draft("Launch", long + "LAST LINE"), recommended = "Wait")
        compose.onNodeWithText("Recommended: Wait a week.").assertIsDisplayed()
        compose.onNodeWithText("Send: Wait").assertExists()
        compose.onNodeWithText("Send: Launch").assertDoesNotExist()
        compose.onNodeWithText("Launch").performScrollTo().performClick()
        compose.onNodeWithText("LAST LINE", substring = true).assertExists()
        compose.onNodeWithText("Send: Launch").performScrollTo().performClick()
        assertEquals(listOf(1), sent)
    }

    @Test fun shortDraftsAndDraftsWithoutARecommendationStayOpen() {
        show(Draft("Wait", long), Draft("Launch", long))
        compose.onNodeWithText("Send: Wait").assertExists()
        compose.onNodeWithText("Send: Launch").assertExists()
    }

    @Test fun editAsksBeforeItReplacesADraft() {
        show(Draft("Wait", "Hold it."))
        compose.onNodeWithText("Edit").performClick()
        assertEquals(listOf("Hold it."), edited)
        hasDraft = true
        compose.onNodeWithText("Edit").performClick()
        compose.onNodeWithText("Keep draft").performClick()
        assertEquals(1, edited.size)
        compose.onNodeWithText("Edit").performClick()
        compose.onNodeWithText("Replace").performClick()
        assertEquals(2, edited.size)
    }

    @Test fun anOpenQuestionBlocksSendAndSaysWhyButLeavesEdit() {
        waitsFor = R.string.suggestion_answer_question
        show(Draft("Wait", "Hold it."))
        compose.onNodeWithText("Send").assertIsNotEnabled()
        compose.onNodeWithText("Answer the question first, then send").assertIsDisplayed()
        compose.onNodeWithText("Edit").performClick()
        assertEquals(listOf("Hold it."), edited)
        waitsFor = null
        compose.onNodeWithText("Send").performClick()
        assertEquals(listOf(0), sent)
    }

    @Test fun aRefusedDraftCanStillBeCopiedAndDiscarded() {
        var discarded = 0
        val refused = OutboxEntity("c1", "env", "thread", "suggestion:s1:0", "Merge it.", "start_immediately", null, null,
            status = "rejected", error = "This suggestion is no longer current. Check the thread before sending.")
        compose.setContent {
            Box(Modifier.width(340.dp)) { OutboxMessageCard(refused, null, onRetry = {}, onCancel = { discarded++ }) }
        }
        compose.onNodeWithText("Merge it.").assertIsDisplayed()
        compose.onNodeWithContentDescription("Copy message").assertIsDisplayed()
        compose.onNodeWithContentDescription("Discard").assertIsDisplayed().performClick()
        assertEquals(1, discarded)
    }

    @Test fun nextIsOfferedOnlyAfterTheOpenThreadStopsNeedingTheUserAndNeverOpensItself() {
        var need by mutableStateOf<Need?>(null)
        var next by mutableStateOf<String?>("Upgrade the driver")
        var opened = 0
        compose.setContent { NextNeedsYou(need, next) { opened++ } }
        compose.onNodeWithText("Next: Upgrade the driver").assertDoesNotExist()
        need = Need.Suggestion
        compose.waitForIdle()
        need = null
        compose.onNodeWithText("Next: Upgrade the driver").assertIsDisplayed()
        assertEquals(0, opened)
        compose.onNodeWithText("Next: Upgrade the driver").performClick()
        assertEquals(1, opened)
        next = null
        compose.onNodeWithText("Nothing else needs you").assertIsDisplayed()
        // An answered question offers another thread, but does not announce that there is none.
        need = Need.Answer
        compose.waitForIdle()
        need = null
        compose.onNodeWithText("Nothing else needs you").assertDoesNotExist()
        next = "Upgrade the driver"
        compose.onNodeWithText("Next: Upgrade the driver").assertIsDisplayed()
    }
}
