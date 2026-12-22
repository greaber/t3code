package codes.t3.android.ui.thread

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import codes.t3.android.protocol.SentSuggestion
import codes.t3.android.protocol.SuggestedMessage
import codes.t3.android.protocol.SuggestedMessageResult
import codes.t3.android.ui.components.MarkdownText
import codes.t3.android.ui.theme.T3Theme
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/** A reply with one suggestion, over a server the test answers for. */
class SuggestedMessageCardTest {
    @get:Rule val compose = createComposeRule()

    private val reply = "```t3-message id=\"1\" to=\"t3-thread://v2/env/thread\"\nThe block’s own text.\n```"
    private val unsent = SuggestedMessage("1", "Unblock it", "Use the retry helper.", 0, "thread", "Fix the build", null, null)
    private var stored = unsent
    private var connected by mutableStateOf(true)
    private var shown by mutableStateOf(true)
    private var editing = false
    private var answer = CompletableDeferred<SuggestedMessageResult>()
    private val sends = mutableListOf<String>()
    private val scope = MainScope()
    private val messages = SuggestedMessages(
        scope,
        read = { if (connected) listOf(stored) else throw IOException("Socket closed") },
        deliver = { id, text ->
            sends.add("$id: $text")
            answer.await()
        },
    )

    @After fun stop() = scope.cancel()

    private fun show() = compose.setContent {
        T3Theme {
            if (shown) MarkdownText(
                reply,
                suggestedMessage = suggestedMessageCards(messages, connected, "Studio", {}, { editing = it }),
            )
        }
    }

    private fun button(text: String) = compose.onNodeWithText(text)

    @Test fun aRefusedEditStaysAndCanBeSentAgain() {
        show()
        compose.onNodeWithText("The block’s own text.").assertDoesNotExist()
        button("Edit").performClick()
        compose.onNode(hasSetTextAction()).assertIsFocused().performTextReplacement("/compact ")
        compose.runOnIdle { assertEquals(true, editing) }
        button("Send").performClick()
        button("Sending…").assertExists()
        button("Send").assertIsNotEnabled()
        compose.runOnIdle { answer.complete(SuggestedMessageResult(refused = "command")) }
        compose.onNodeWithText("Not sent. Text that starts with a slash", substring = true).assertExists()
        button("/compact ").assertExists()

        // It leaves composition when it scrolls away.
        compose.runOnIdle { shown = false }
        compose.runOnIdle { shown = true }
        compose.onNode(hasSetTextAction()).performTextReplacement(" Use the new helper.")
        compose.onNodeWithText("Not sent.", substring = true).assertDoesNotExist()
        answer = CompletableDeferred()
        button("Send").assertIsEnabled().performClick()
        compose.runOnIdle {
            assertEquals(listOf("1: /compact ", "1:  Use the new helper."), sends)
            val sent = SentSuggestion("Sent from the desktop.", "2026-01-01T00:00:00.000Z", "delivered")
            stored = unsent.copy(sent = sent)
            answer.complete(SuggestedMessageResult(sent = sent))
        }
        button("Sent from the desktop.").assertExists()
        button("This is the text that was sent. It differs from yours.").assertExists()
        button("Send").assertDoesNotExist()
        compose.runOnIdle { assertEquals(false, editing) }
    }

    @Test fun aSendCutOffIsSettledByTheReadAfterReconnecting() {
        show()
        button("Send").performClick()
        compose.runOnIdle {
            stored = unsent.copy(sent = SentSuggestion(unsent.text, "2026-01-01T00:00:00.000Z", "waiting"))
            connected = false
            answer.completeExceptionally(IOException("Socket closed"))
        }
        button("Not confirmed. This checks again once the connection is back.").assertExists()
        button("Send").assertIsNotEnabled()
        compose.runOnIdle { connected = true }
        compose.onNodeWithText("Waiting in the thread’s queue.", substring = true).assertExists()

        compose.runOnIdle { stored = stored.copy(sent = stored.sent!!.copy(state = "delivered")) }
        compose.mainClock.advanceTimeBy(31_000)
        compose.onNodeWithText("Waiting in the thread’s queue.", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Sent ", substring = true).assertExists()
    }

    @Test fun offersOnlyTheTextAndTheReasonWhenItCannotBeSent() {
        stored = unsent.copy(title = null, problem = "other-machine", hiddenCharacters = 2)
        show()
        button("This thread is on another machine.").assertExists()
        button(unsent.text).assertExists()
        compose.onNodeWithText("T3 Code removed 2 hidden characters", substring = true).assertExists()
        compose.onNodeWithContentDescription("Copy message").assertExists()
        button("Send").assertDoesNotExist()
        button("Edit").assertDoesNotExist()
    }
}
