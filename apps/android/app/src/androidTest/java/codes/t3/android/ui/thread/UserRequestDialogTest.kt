package codes.t3.android.ui.thread

import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import codes.t3.android.sync.SecretField
import codes.t3.android.sync.UserCard
import codes.t3.android.ui.theme.T3Theme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class UserRequestDialogTest {
    @get:Rule val compose = createComposeRule()

    @Test fun requiresEachFieldAndIdentifiesTheServerAndFileAccess() {
        val fields = listOf(SecretField("user", "Account", null, false), SecretField("pin", "Code", null, true))
        val card = UserCard("thread", "id", "Sign in", "Publish a test build", null, true, fields)
        var answer: Map<String, String>? = null
        compose.setContent {
            T3Theme { UserRequestDialog(card, "Studio", onClose = {}) { answer = it } }
        }
        compose.onNodeWithText("Server · Studio").assertExists()
        compose.onNodeWithText("24 hours", substring = true).assertExists()
        val inputs = compose.onAllNodes(hasSetTextAction())
        val save = compose.onNodeWithText("Save securely")
        inputs[0].performScrollTo().performTextInput("user")
        save.assertIsNotEnabled()
        inputs[1].performScrollTo().performTextInput("example")
        save.assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(mapOf("user" to "user", "pin" to "example"), answer) }
    }

    @Test fun cancelLeavesTheRequestOpenAndDeclineExplicitlySendsNoValues() {
        val card = UserCard("thread", "id", "Sign in", "", null, false, listOf(SecretField("", "Code", null, true)))
        val answers = mutableListOf<Map<String, String>?>()
        var closed = false
        compose.setContent {
            T3Theme { UserRequestDialog(card, "Studio", onClose = { closed = true }) { answers.add(it) } }
        }
        compose.onNodeWithText("Cancel").performClick()
        compose.runOnIdle {
            assertEquals(true, closed)
            assertEquals(0, answers.size)
        }
        compose.onNodeWithText("Decline").performClick()
        compose.runOnIdle { assertEquals(listOf(null), answers) }
    }
}
