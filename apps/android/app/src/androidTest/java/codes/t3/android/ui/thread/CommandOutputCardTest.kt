package codes.t3.android.ui.thread

import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import codes.t3.android.data.ThreadItemEntity
import codes.t3.android.ui.theme.T3Theme
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test

class CommandOutputCardTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun outputLoadsOnlyWhenTheStepOpensAndReopeningRetriesIt() {
        val title = "$ echo " + "a long command ".repeat(6).trim()
        val command = ThreadItemEntity(
            "env", "thread", "cmd", 1, "command_execution", "tool", title,
            "", """{"outputOmitted":true}""", false, "completed", 0, 0,
        )
        val silent = command.copy(itemId = "silent", title = "$ true", ordinal = 2, detailJson = null)
        val scroll = ThreadScrollState(0, null)
        val first = CompletableDeferred<String?>()
        var calls = 0
        compose.setContent {
            T3Theme {
                LazyColumn(Modifier.width(320.dp)) {
                    item {
                        WorkGroupCard(TimelineDisplayEntry.WorkGroup(listOf(command, silent)), scroll) {
                            if (++calls == 1) first.await() else "Command succeeded"
                        }
                    }
                }
            }
        }
        compose.onNodeWithText("Worked · 2 steps", substring = true).performClick()
        compose.onNodeWithText("$ true").performClick()
        compose.onNodeWithText("No output").performScrollTo().assertIsDisplayed()
        compose.runOnIdle { assertEquals(0, calls) }
        fun toggle() = compose.onNodeWithText(title).performScrollTo().performClick()
        toggle()
        compose.onNodeWithText("Loading output…").performScrollTo().assertIsDisplayed()
        val layouts = mutableListOf<TextLayoutResult>()
        compose.onNodeWithText(title, useUnmergedTree = true)
            .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        assertFalse(layouts.single().hasVisualOverflow)
        first.complete(null)
        compose.onNodeWithText("Output unavailable", substring = true).performScrollTo().assertIsDisplayed()
        toggle()
        toggle()
        compose.onNodeWithText("Command succeeded").performScrollTo().assertIsDisplayed()
        compose.runOnIdle { assertEquals(2, calls) }
    }
}
