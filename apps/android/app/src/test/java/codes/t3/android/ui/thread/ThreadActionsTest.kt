package codes.t3.android.ui.thread

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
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

    @Test fun threadSwitchKeepsTextAndCursorScopedToTheirServer() {
        actions.edit(first, draft)
        actions.edit(other, TextFieldValue("different"))
        assertEquals(TextFieldValue(), actions.value(first.copy(threadId = "b")))
        assertEquals(draft, actions.value(first))
        actions.retainEnvironments(setOf("personal"))
        assertEquals(TextFieldValue(), actions.value(first))
        assertEquals("different", actions.value(other).text)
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
