package codes.t3.android.ui.home

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.platform.app.InstrumentationRegistry
import codes.t3.android.T3Application
import codes.t3.android.data.EnvironmentEntity
import codes.t3.android.ui.theme.T3Theme
import codes.t3.android.ui.thread.threadActions
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Rule
import org.junit.Test

class HomeNavigationTest {
    @get:Rule val compose = createComposeRule()
    private val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as T3Application
    private val env = UUID.randomUUID().toString()

    @After
    fun cleanup() = runBlocking {
        app.syncManager.db.environments().deleteById(env)
    }

    @Test
    fun returningToAttentionPreservesTheFilterAndSearch() {
        runBlocking {
            app.syncManager.db.environments().upsert(EnvironmentEntity(env, "Offline", "http://localhost", "", enabled = false))
        }
        var home by mutableStateOf(true)
        compose.setContent {
            T3Theme {
                val holder = rememberSaveableStateHolder()
                if (home) holder.SaveableStateProvider("home") {
                    HomeScreen(threadActions(), app.syncManager, { _, _ -> }, {}, {})
                }
            }
        }
        val attention = hasText("Attention", substring = true) and hasClickAction()
        fun awaitHome() = compose.waitUntil(5_000) {
            compose.onAllNodes(attention).fetchSemanticsNodes().isNotEmpty()
        }
        awaitHome()
        compose.onNode(attention).performClick()
        compose.onNodeWithContentDescription("Search threads").performClick()
        compose.onNode(hasSetTextAction()).performTextInput("needle")
        compose.runOnIdle { home = false }
        compose.onNode(attention).assertDoesNotExist()
        compose.runOnIdle { home = true }
        awaitHome()
        compose.onNode(attention).assertIsSelected()
        compose.onNode(hasSetTextAction()).assertTextContains("needle")
    }
}
