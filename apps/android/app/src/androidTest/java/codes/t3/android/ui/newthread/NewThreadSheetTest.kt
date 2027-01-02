package codes.t3.android.ui.newthread

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.platform.app.InstrumentationRegistry
import codes.t3.android.T3Application
import codes.t3.android.data.EnvironmentEntity
import codes.t3.android.data.ProjectEntity
import codes.t3.android.protocol.ProviderModelOption
import codes.t3.android.protocol.ProviderOption
import codes.t3.android.protocol.ProviderSkillOption
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.ui.theme.T3Theme
import java.util.UUID
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test

class NewThreadSheetTest {
    @get:Rule val compose = createComposeRule()

    private val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as T3Application
    private val db = app.syncManager.db
    private val env = UUID.randomUUID().toString()
    private val efforts = listOf("low", "high")
    private val codex = ProviderOption("codex", "codex", "Codex", "ready", listOf(ProviderModelOption("astra", "Astra")))
    private val claude = ProviderOption(
        "claude", "claudeAgent", "Claude", "ready",
        listOf(ProviderModelOption("sonnet", "Sonnet", effortValues = efforts), ProviderModelOption("opus", "Opus", effortValues = efforts)),
    )

    private suspend fun publish(vararg providers: ProviderOption) = db.environments().updateProvidersJson(
        env, T3AuthClient.DefaultJson.encodeToString(ListSerializer(ProviderOption.serializer()), providers.toList()),
    )

    @Test
    fun nothingIsPreselectedUntilAProviderIsReady() {
        runBlocking { publish(codex.copy(state = "error"), claude.copy(state = "error")) }
        val draft = NewThreadDraft()
        compose.setContent {
            T3Theme { NewThreadSheet(app.syncManager, draft, onThreadCreated = { _, _ -> }, onDismiss = {}) }
        }
        compose.waitForIdle()
        if (compose.onAllNodesWithText("Test server").fetchSemanticsNodes().isNotEmpty()) {
            compose.onNodeWithText("Test server").performClick()
        }
        awaitText("Codex")
        compose.onNodeWithText("Codex").assertIsNotSelected()
        // This row shows whenever Start Thread has a model, here the project's default.
        compose.onNodeWithText("Reasoning effort").assertDoesNotExist()
        runBlocking { publish(codex.copy(state = "error"), claude) }
        compose.waitUntil { draft.model == "sonnet" }
        compose.onNodeWithText("Claude").assertIsSelected()
    }

    @Before
    fun addServer() = runBlocking {
        db.environments().upsert(EnvironmentEntity(env, "Test server", "http://127.0.0.1:9", ""))
        db.projects().upsertAll(listOf("Alpha", "Beta").map {
            ProjectEntity(env, it, it, "/$it", "claude", "opus", null, null, 1)
        })
        publish(codex, claude)
    }

    @After
    fun removeServer() = runBlocking {
        db.projects().deleteByEnvironment(env)
        db.environments().deleteById(env)
    }

    private fun awaitText(text: String) = compose.waitUntil(10_000) {
        compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
    }

    private fun checkEntries() {
        awaitText("Beta")
        compose.onNodeWithText("Claude").assertIsSelected()
        compose.onNodeWithText("Beta").assertIsSelected()
        compose.onNodeWithText("high").assertExists()
        compose.onNodeWithContentDescription("Initial message").assertTextContains("Half a thought")
    }

    @Test
    fun serverUpdatesAndClosingTheSheetKeepWhatTheUserEntered() {
        val draft = NewThreadDraft()
        var shown by mutableStateOf(true)
        compose.setContent {
            T3Theme { if (shown) NewThreadSheet(app.syncManager, draft, onThreadCreated = { _, _ -> }, onDismiss = {}) }
        }
        compose.waitForIdle()
        if (compose.onAllNodesWithText("Test server").fetchSemanticsNodes().isNotEmpty()) {
            compose.onNodeWithText("Test server").performClick()
        }
        awaitText("Beta")
        compose.onNodeWithText("Beta").performClick()
        compose.onNodeWithText("Claude").performScrollTo().performClick()
        compose.onNodeWithText("Opus").performScrollTo().performClick()
        compose.onNodeWithText("Provider default").performScrollTo().performClick()
        compose.onNodeWithText("high").performClick()
        compose.onNodeWithContentDescription("Initial message").performScrollTo().performTextInput("Half a thought")

        // An agent that adds a skill makes the server send every provider again.
        val skills = listOf(ProviderSkillOption("new-skill"))
        runBlocking { publish(codex.copy(label = "Codex 2", skills = skills), claude.copy(skills = skills)) }
        awaitText("Codex 2")
        checkEntries()

        compose.runOnIdle { shown = false }
        compose.waitForIdle()
        compose.runOnIdle { shown = true }
        awaitText("Codex 2")
        checkEntries()

        runBlocking { db.projects().delete(env, "Beta") }
        compose.waitUntil { compose.onAllNodesWithText("Beta").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithText("Alpha").assertIsNotSelected()
        compose.onNodeWithText("Start Thread").assertIsNotEnabled()
        compose.onNodeWithText("Alpha").performScrollTo().performClick()
        compose.onNodeWithText("Start Thread").assertIsEnabled()

        runBlocking { publish(codex) }
        compose.waitUntil { compose.onAllNodesWithText("Claude").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithText("Codex").assertIsNotSelected()

        // Tapping the selected provider again must not reopen the choice of model.
        repeat(2) { compose.onNodeWithText("Codex").performScrollTo().performClick() }
        compose.runOnIdle { assertEquals("astra", draft.model) }
    }
}
