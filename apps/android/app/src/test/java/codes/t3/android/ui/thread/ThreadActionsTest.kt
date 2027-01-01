package codes.t3.android.ui.thread

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import codes.t3.android.data.SidebarInfo
import codes.t3.android.protocol.InboxLine
import codes.t3.android.protocol.ThreadSuggestion
import codes.t3.android.protocol.UserQuestion
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ThreadActionsTest {
    private val first = ThreadKey("work", "a")
    private val other = ThreadKey("personal", "a")
    private val draft = TextFieldValue("Send when ready", TextRange(4))
    private val errors = mutableListOf<String>()
    private val actions = ThreadActions { errors.add(it) }

    @Before fun init() = Dispatchers.setMain(StandardTestDispatcher())
    @After fun reset() = Dispatchers.resetMain()

    @Test fun questionEditsSurviveNavigationAndFailedSubmissionOnlyForThatRequest() = runTest {
        fun draft(key: ThreadKey, id: String) = actions.questionDraft(key, id, emptyList())
        val response = draft(first, "q")
        response.choices.value = mapOf("a" to listOf("yes"))
        response.custom.value = mapOf("b" to "my answer")
        assertTrue(draft(other, "q").choices.value.isEmpty())
        assertTrue(draft(first, "new").custom.value.isEmpty())
        actions.respond(first, "q") { error("Offline") }
        runCurrent()
        assertEquals(listOf("yes"), draft(first, "q").choices.value["a"])
        assertEquals("my answer", draft(first, "q").custom.value["b"])
        actions.respond(first, "q") {}
        runCurrent()
        assertTrue(draft(first, "q").custom.value.isEmpty())
    }

    @Test fun textTypedIntoAQuestionThatClosesUnansweredReturnsToTheMessageBox() = runTest {
        val questions = listOf(UserQuestion("a", "", "First?"), UserQuestion("b", "", "Second?"))
        fun type(id: String) = actions.questionDraft(first, id, questions).apply {
            custom.value = mapOf("a" to "my answer", "b" to " ")
        }
        type("dismissed")
        actions.edit(first, TextFieldValue("Already here"))
        actions.respond(first, "dismissed") { actions.returnAnswers(first, "dismissed") }
        runCurrent()
        assertEquals("Already here\n\nmy answer", actions.value(first).text)

        // The sent message leaves the box before the unsent answer comes back to it.
        type("replaced")
        actions.edit(first, TextFieldValue("Why these?"))
        actions.send(first, "replaced") { assertEquals("Why these?", it) }
        runCurrent()
        assertEquals("my answer", actions.value(first).text)
        assertEquals("", actions.value(other).text)
    }

    @Test fun switchingThreadsDoesNotChangeAQueuedDraftIntoASteer() {
        actions.toggleDispatch(first)
        actions.edit(first, draft)
        assertTrue(actions.prefersSteer(other))
        assertFalse(actions.prefersSteer(first))
        actions.retainEnvironments(setOf("personal"))
        assertTrue(actions.prefersSteer(first))
    }

    @Test fun threadSwitchKeepsTextAndCursorScopedToTheirServer() {
        actions.edit(first, draft)
        actions.edit(other, TextFieldValue("different"))
        assertEquals(TextFieldValue(), actions.value(first.copy(threadId = "b")))
        assertEquals(draft, actions.value(first))
        actions.retainEnvironments(setOf("personal"))
        assertEquals(TextFieldValue(), actions.value(first))
        assertEquals("different", actions.value(other).text)
    }

    @Test fun settlementRequiresConfirmationAndLocksOnlyTheSubmittedThread() = runTest {
        val receipt = CompletableDeferred<Unit>()
        val undo = SettleUndo(first, true, SidebarInfo(pinOrderKey = "z"), null)
        var returnedHome = 0
        fun returnHome(): Boolean {
            returnedHome++
            return true
        }
        repeat(2) { actions.changeSettlement(first, undo, ::returnHome) { receipt.await() } }
        runCurrent()
        assertTrue(actions.isChangingSettlement(first))
        assertTrue(actions.isSettling(first))
        assertFalse(actions.isChangingSettlement(other))
        assertEquals(0, returnedHome)
        assertEquals(null, actions.settleUndo)
        receipt.complete(Unit)
        runCurrent()
        assertEquals(1, returnedHome)
        actions.dismissUndo(other)
        assertEquals(undo, actions.settleUndo)
        actions.changeSettlement(first) {}
        assertTrue(actions.isChangingSettlement(first))
        assertFalse(actions.isSettling(first))
        assertEquals(null, actions.settleUndo)
        runCurrent()
        actions.changeSettlement(first, undo, onSettled = { false }) {}
        runCurrent()
        assertEquals(null, actions.settleUndo)
        actions.changeSettlement(first, undo, ::returnHome) {
            throw codes.t3.android.sync.CommandQueuedOffline()
        }
        runCurrent()
        assertEquals(1, returnedHome)
        assertEquals(null, actions.settleUndo)
        assertFalse(actions.isChangingSettlement(first))
        assertTrue(errors.single().contains("Queued offline"))
    }

    @Test fun onlyTheLastActionCanBeUndoneAndNotAfterLeavingTheList() = runTest {
        val settled = SettleUndo(first, true, SidebarInfo(), null)
        val line = DismissedLine(other, InboxLine(InboxLine.Kind.FollowUp, "Tidy up"))
        actions.changeSettlement(first, settled) {}
        runCurrent()
        actions.dismissLine(line) {}
        runCurrent()
        assertEquals(null to line, actions.settleUndo to actions.dismissed)
        actions.changeSettlement(first, settled) {}
        runCurrent()
        assertEquals(settled to null, actions.settleUndo to actions.dismissed)
        // The slower server confirms the earlier action last.
        val slow = CompletableDeferred<Unit>()
        actions.dismissLine(DismissedLine(first, line.line)) { slow.await() }
        actions.dismissLine(line) {}
        runCurrent()
        slow.complete(Unit)
        runCurrent()
        assertEquals(null to line, actions.settleUndo to actions.dismissed)
        actions.dismissLine(DismissedLine(first, line.line), onDismissed = { false }) {}
        runCurrent()
        assertEquals(null to line, actions.settleUndo to actions.dismissed)
    }

    @Test fun discussingAWatcherSuggestionKeepsBothDraftsAndNeverCopiesAProposedInstruction() {
        val card = ThreadSuggestion("id", "Pause?", "High usage", listOf(ThreadSuggestion.Draft("Stop", "Stop now")), 1,
            recommendation = "Review usage.", watcherThreadId = "overview")
        val target = ThreadKey("work", "overview")
        actions.edit(first, draft)
        assertEquals(target, actions.discussSuggestion(first, card, "Kept draft"))
        assertEquals(draft, actions.value(first))
        assertTrue(actions.value(target).text.contains("> Review usage."))
        assertFalse(actions.value(target).text.contains("Stop now"))
        actions.edit(target, draft)
        actions.discussSuggestion(first, card, "Kept draft")
        assertEquals(draft, actions.value(target))
        assertEquals(listOf("Kept draft"), errors)
    }

    @Test fun doubleTapQueuesOnceAndOnlyClearsTheSubmittedTextOnSuccess() = runTest {
        val saved = CompletableDeferred<Unit>()
        val sent = mutableListOf<String>()
        actions.edit(first, draft)
        repeat(2) { actions.send(first) { sent.add(it); saved.await() } }
        runCurrent()
        assertTrue(actions.isSending(first))
        assertEquals(draft, actions.value(first))
        actions.edit(first, TextFieldValue("Next message"))
        saved.complete(Unit)
        runCurrent()
        assertEquals(listOf(draft.text), sent)
        assertFalse(actions.isSending(first))
        assertEquals("Next message", actions.value(first).text)
        actions.send(first) { sent.add(it) }
        runCurrent()
        assertEquals(TextFieldValue(), actions.value(first))
        assertEquals(listOf(draft.text, "Next message"), sent)
    }

    @Test fun offlineReceiptIsReportedAsQueuedAndKeepsTheUnconfirmedAnswer() = runTest {
        val answer = actions.questionDraft(first, "q", emptyList())
        val queued = codes.t3.android.sync.CommandQueuedOffline()
        actions.respond(first, "q") { throw queued }
        runCurrent()
        assertEquals(queued.message, errors.single())
        assertEquals(answer, actions.questionDraft(first, "q", emptyList()))
        assertFalse(actions.isResponding(first, "q"))
    }

    @Test fun failureKeepsDraftAndResponsesStayLockedAcrossScreensUntilCompletion() = runTest {
        actions.edit(first, draft)
        actions.send(first) { error("Storage unavailable") }
        val release = CompletableDeferred<Unit>()
        var attempts = 0
        repeat(2) { actions.respond(first, "q") { attempts++; release.await() } }
        runCurrent()
        assertEquals(1, attempts)
        assertTrue(actions.isResponding(first, "q"))
        assertFalse(actions.isResponding(other, "q"))
        assertEquals(draft, actions.value(first))
        assertFalse(actions.isSending(first))
        assertTrue(errors.single().contains("Storage unavailable"))
        release.complete(Unit)
        runCurrent()
        assertFalse(actions.isResponding(first, "q"))
    }

    @Test fun anInterruptedCommandShowsTheActionAndHidesInternalCancellationDetails() = runTest {
        actions.perform("Could not confirm Stop.") { throw CancellationException("The coroutine scope left the composition") }
        runCurrent()
        assertEquals(listOf("Could not confirm Stop."), errors)
    }
}
