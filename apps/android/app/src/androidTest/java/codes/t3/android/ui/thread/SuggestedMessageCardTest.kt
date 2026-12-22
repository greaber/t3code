package codes.t3.android.ui.thread

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import codes.t3.android.data.OutboxEntity
import codes.t3.android.protocol.SuggestedMessage
import codes.t3.android.protocol.SuggestedMessageState
import codes.t3.android.ui.components.MarkdownText
import codes.t3.android.ui.theme.T3Theme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class SuggestedMessageCardTest {
    @get:Rule val compose = createComposeRule()

    private val message = SuggestedMessage("env", "thread", "Unblock it", "Use the retry helper.", 0)
    private val known = SuggestedMessageState.Known("Fix the build", null, "start", "id:0", null)
    private var activity by mutableStateOf(SuggestionActivity(state = known))
    private var entry by mutableStateOf<OutboxEntity?>(null)
    private var connected by mutableStateOf(true)
    private var editing = false
    private val sends = mutableListOf<List<String>>()

    private fun show(shown: SuggestedMessage = message) = compose.setContent {
        T3Theme {
            SuggestedMessageContent(
                message = shown, block = SuggestionBlock.Complete, serverLabel = "Studio", showServer = false,
                connected = connected, threadTitle = null, activity = activity, entry = entry, checkError = null,
                steers = true, onOpen = {}, onDraft = { activity = activity.copy(draft = it) }, onEditing = { editing = it },
                onSend = { text, commandId, mode ->
                    sends.add(listOf(text, commandId, mode))
                    activity = activity.copy(submitted = true)
                },
            )
        }
    }

    private fun assertCannotSend(reason: String) {
        compose.onNodeWithText(reason).assertExists()
        compose.onNodeWithText("Send").assertDoesNotExist()
        compose.onNodeWithText(message.text).assertExists()
        compose.onNodeWithContentDescription("Copy message").assertExists()
    }

    @Test fun sendsTheEditOnceAndThenShowsWhatTheServerKept() {
        show()
        compose.onNodeWithText("Edit").performClick()
        compose.onNode(hasSetTextAction()).assertIsFocused().performTextReplacement("Use the new helper.")
        compose.runOnIdle { assertEquals(true, editing) }
        compose.onNodeWithText("Send").performClick()
        compose.onNodeWithText("Sending…").assertExists()
        compose.onNodeWithText("Send").assertDoesNotExist()
        compose.runOnIdle {
            assertEquals(false, editing)
            assertEquals(listOf(listOf("Use the new helper.", "id:0", "steer")), sends)
            activity = activity.copy(
                submitted = false,
                state = known.copy(sent = SuggestedMessageState.Sent("Sent from the desktop.", "queued")),
            )
        }
        compose.onNodeWithText("Sent from the desktop.").assertExists()
        compose.onNodeWithText("Queued. The agent gets this when its current turn ends.").assertExists()
        compose.onNodeWithText("This is the text that was sent. It differs from yours.").assertExists()
    }

    @Test fun saysWhyItCannotSendAndKeepsTheText() {
        show()
        for ((state, reason) in listOf(
            SuggestedMessageState.Missing to "This thread no longer exists.",
            SuggestedMessageState.Unsupported to "Update T3 Code on Studio to send this from here.",
            known.copy(blocked = "archived") to "This thread is archived. Unarchive it to send this.",
        )) {
            compose.runOnIdle { activity = SuggestionActivity(state = state) }
            assertCannotSend(reason)
        }
        compose.runOnIdle { connected = false }
        assertCannotSend("Studio is not connected, so this can’t be sent now.")
    }

    @Test fun aRefusedMessageCanBeSentAgainButOneOnItsWayCannot() {
        val row = OutboxEntity("id:0", "env", "thread", "id", "Use the retry helper.", "steer", null, null)
        entry = row.copy(status = "confirming", error = "socket closed")
        show()
        compose.onNodeWithText("Not confirmed yet. Retrying automatically.").assertExists()
        compose.onNodeWithText("Send").assertDoesNotExist()
        compose.runOnIdle { entry = row.copy(status = "rejected", error = "Still preparing its worktree.") }
        compose.onNodeWithText("Not sent. Still preparing its worktree.").assertExists()
        compose.onNodeWithText("Send").assertExists()
    }

    @Test fun warnsAboutHiddenCharactersAndHoldsSendUntilTheServerAnswers() {
        activity = SuggestionActivity()
        show(message.copy(hiddenCharacters = 2))
        compose.onNodeWithText("T3 Code removed 2 hidden characters", substring = true).assertExists()
        compose.onNodeWithText("Send").assertIsNotEnabled()
    }

    @Test fun onlyMessagesThatCanHoldSuggestionsRenderThem() {
        val block = "```t3-message to=\"t3-thread://v2/env/thread\"\nUse the retry helper.\n```"
        var suggestions by mutableStateOf(false)
        compose.setContent {
            T3Theme {
                MarkdownText(block, suggestedMessage = if (suggestions) { shown, _ ->
                    androidx.compose.material3.Text("card for ${shown.threadId}")
                } else null)
            }
        }
        compose.onNodeWithText("card for thread").assertDoesNotExist()
        compose.runOnIdle { suggestions = true }
        compose.onNodeWithText("card for thread").assertExists()
    }
}
