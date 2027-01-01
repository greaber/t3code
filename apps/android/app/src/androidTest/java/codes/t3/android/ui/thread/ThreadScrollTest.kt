package codes.t3.android.ui.thread

import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.room.withTransaction
import androidx.test.platform.app.InstrumentationRegistry
import codes.t3.android.R
import codes.t3.android.T3Application
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.ThreadItemEntity
import codes.t3.android.ui.theme.T3Theme
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class ThreadScrollTest {
    @get:Rule val compose = createComposeRule()

    private val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as T3Application
    private val items = app.syncManager.db.threadItems()
    private val requests = app.syncManager.db.pendingRequests()
    private val env = UUID.randomUUID().toString()
    private var visits by mutableStateOf(listOf(0))
    private val reply = ThreadItemEntity(
        env, "thread", "reply", 1, "assistant_message", "assistant", null,
        "Line\n".repeat(90), null, true, null, 1, 1,
    )

    @After
    fun cleanUp() = runBlocking {
        items.deleteByEnvironment(env)
        requests.deleteByEnvironment(env)
    }

    private fun openThread() {
        val positions = ThreadScrollPositions()
        compose.setContent {
            T3Theme {
                for (visit in visits) key(visit) {
                    ThreadScreen(
                        envId = env,
                        threadId = "thread",
                        syncManager = app.syncManager,
                        scrollPositions = positions,
                        onBack = {},
                        onSettled = { false },
                        onOpenDiff = { _, _ -> },
                        onOpenFiles = { _, _, _ -> },
                    )
                }
            }
        }
    }

    private fun awaitText(text: String) {
        compose.waitUntil {
            compose.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty()
        }
    }

    private fun closeAndReopen(whileAway: () -> Unit = {}) {
        compose.runOnIdle { visits = emptyList() }
        compose.waitForIdle()
        whileAway()
        compose.runOnIdle { visits = listOf(0) }
    }

    @Test
    fun opensAtEndAndFollowsGrowthInTheSameReply() {
        runBlocking { items.upsert(reply) }
        openThread()
        awaitText("Line")
        compose.onNodeWithText("Streaming…").assertIsDisplayed()

        runBlocking { items.upsert(reply.copy(text = reply.text + "Another line\n".repeat(50))) }
        awaitText("Another line")
        compose.onNodeWithText("Streaming…").assertIsDisplayed()

        compose.onNode(hasScrollToIndexAction()).performSemanticsAction(SemanticsActions.ScrollBy) {
            it(0f, -500f)
        }
        compose.onNodeWithText("Streaming…").assertIsNotDisplayed()
    }

    @Test
    fun tappingReportTextKeepsItOpenUntilTheHeaderIsTapped() {
        val report = reply.copy(type = "subagent", title = "Review", text = "Build passed", streaming = false)
        runBlocking { items.upsert(report) }
        openThread()
        awaitText("Review")
        compose.onNodeWithText("Review").performClick()
        compose.onNodeWithText("Build passed").performTouchInput { click() }
        compose.onNodeWithText("Build passed").assertIsDisplayed()
        compose.onNodeWithText("Review").performClick()
        compose.onNodeWithText("Build passed").assertDoesNotExist()
    }

    @Test
    fun expandingWorkAtTheBottomKeepsTheStartOfTheOutputVisible() {
        val work = reply.copy(type = "command_execution", title = "Build logs")
        runBlocking { items.upsert(work) }
        openThread()
        awaitText("Build logs")
        compose.onNodeWithText("Build logs").performClick()
        compose.onNodeWithText("Build logs", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithContentDescription(app.getString(R.string.thread_jump_to_bottom)).assertIsDisplayed()
    }

    @Test
    fun closingACommandThatBecamePartOfAGroupKeepsTheOtherStepsVisible() {
        val work = reply.copy(type = "command_execution", title = "Build logs", text = "Compiling")
        runBlocking { items.upsert(work) }
        openThread()
        awaitText("Build logs")
        compose.onNodeWithText("Build logs").performClick()
        runBlocking { items.upsert(work.copy(itemId = "test", ordinal = 2, title = "Tests")) }
        awaitText("Worked")
        compose.onNodeWithText("Compiling", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("Build logs").performClick()
        compose.onNodeWithText("Compiling", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithText("Tests").assertIsDisplayed()
    }

    @Test
    fun reopensTheSameLineInsideAnExpandedGroupAndStep() {
        val work = reply.copy(type = "command_execution", title = "Build logs")
        val next = work.copy(itemId = "test", ordinal = 2, title = "Tests")
        runBlocking { items.upsertAll(listOf(work, next)) }
        openThread()
        awaitText("Worked")
        compose.onNodeWithText("Worked", substring = true).performClick()
        compose.onNodeWithText("Build logs").performClick()
        compose.onNode(hasScrollToIndexAction()).performSemanticsAction(SemanticsActions.ScrollBy) {
            it(0f, 900f)
        }
        fun outputTop() = compose.onNodeWithText("Line", substring = true, useUnmergedTree = true)
            .getUnclippedBoundsInRoot().top
        val saved = outputTop()
        closeAndReopen()
        awaitText("Worked")
        assertEquals(saved, outputTop())
    }

    @Test
    fun reopeningBeforeTheOldScreenExitsUsesTheLatestReadingPosition() {
        runBlocking { items.upsert(reply) }
        openThread()
        awaitText("Line")
        compose.onNode(hasScrollToIndexAction()).performSemanticsAction(SemanticsActions.ScrollBy) {
            it(0f, -900f)
        }
        fun readingTop() = compose.onNodeWithText("Line", substring = true).getUnclippedBoundsInRoot().top
        val saved = readingTop()
        fun reopenDuringExit() {
            // NavHost keeps the outgoing screen composed during its fade.
            val next = visits.single() + 1
            compose.runOnIdle { visits = visits + next }
            compose.waitUntil {
                compose.onAllNodesWithText("Line", substring = true).fetchSemanticsNodes().size == 2
            }
            compose.runOnIdle { visits = listOf(next) }
        }
        reopenDuringExit()
        assertEquals(saved, readingTop())
        // Make sure jumping to the end supersedes a previously cached position.
        closeAndReopen()
        awaitText("Line")
        assertEquals(saved, readingTop())
        compose.onNodeWithContentDescription(app.getString(R.string.thread_jump_to_bottom)).performClick()
        reopenDuringExit()
        compose.onNodeWithText("Streaming…").assertIsDisplayed()
    }

    @Test
    fun keepsTheReadingPositionAcrossUpdatesAndReopeningUntilJumpToBottom() {
        runBlocking { items.upsert(reply) }
        openThread()
        awaitText("Line")
        compose.onNode(hasScrollToIndexAction()).performTouchInput {
            swipeDown(startY = height * 0.3f, endY = height * 0.7f, durationMillis = 600)
        }
        val jump = compose.onNodeWithContentDescription(app.getString(R.string.thread_jump_to_bottom))
        jump.assertIsDisplayed()
        fun readingTop() = compose.onNodeWithText("Line", substring = true).getUnclippedBoundsInRoot().top
        val saved = readingTop()
        runBlocking { items.upsert(reply.copy(text = reply.text + "Added text\n".repeat(10))) }
        awaitText("Added text")
        assertEquals(saved, readingTop())

        closeAndReopen {
            runBlocking {
                items.upsert(reply.copy(itemId = "earlier", ordinal = 0, text = "History\n".repeat(10)))
                items.upsert(reply.copy(itemId = "later", ordinal = 2, text = "Latest", streaming = false))
            }
        }
        awaitText("Added text")
        assertEquals(saved, readingTop())
        jump.performClick()
        compose.onNodeWithText("Latest").assertIsDisplayed()
        jump.assertDoesNotExist()
        runBlocking { items.upsert(reply.copy(itemId = "new", ordinal = 3, text = "Newest", streaming = false)) }
        awaitText("Newest")
        compose.onNodeWithText("Newest").assertIsDisplayed()
    }

    @Test
    fun closingAReviewedRequestFollowsRepliesDeliveredInTheSameRefresh() {
        runBlocking {
            items.upsert(reply)
            requests.upsert(PendingRequestEntity(
                env, "thread", "req", "approval", "Verify build", "Change\n".repeat(90),
                null, "{}", "pending", 1,
            ))
        }
        openThread()
        awaitText("Review")
        compose.onNodeWithText("Review").performClick()
        compose.onNodeWithText("Verify build").assertIsDisplayed()

        runBlocking {
            app.syncManager.db.withTransaction {
                requests.deleteByEnvironment(env)
                items.upsertAll((2..40).map {
                    reply.copy(itemId = "added-$it", ordinal = it, text = "Reply $it", streaming = false)
                })
            }
        }
        compose.waitUntil { compose.onAllNodesWithText("Review").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithText("Reply 40").assertIsDisplayed()
    }

    @Test
    fun reviewShowsTheStartOfATallRequestAndFollowingResumesWhenItCloses() {
        val request = PendingRequestEntity(
            env, "thread", "req", "approval", "Verify build", "Change\n".repeat(90),
            null, "{}", "pending", 1,
        )
        runBlocking {
            items.upsert(reply)
            requests.upsert(request)
        }
        openThread()
        awaitText("Review")
        compose.onNodeWithText("Verify build").assertIsNotDisplayed()
        compose.onNodeWithText("Review").performClick()
        compose.onNodeWithText("Verify build").assertIsDisplayed()
        runBlocking { requests.deleteByEnvironment(env) }
        // The reply can already be composed behind the request while Room publishes its removal.
        compose.waitUntil { compose.onAllNodesWithText("Review").fetchSemanticsNodes().isEmpty() }
        awaitText("Line")
        compose.onNodeWithText("Streaming…").assertIsDisplayed()
        runBlocking { items.upsert(reply.copy(text = reply.text + "After review\n".repeat(10))) }
        awaitText("After review")
        compose.onNodeWithText("Streaming…").assertIsDisplayed()
    }
}
