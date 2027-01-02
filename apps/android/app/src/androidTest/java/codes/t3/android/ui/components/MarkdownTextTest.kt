package codes.t3.android.ui.components

import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import codes.t3.android.ui.theme.T3Theme
import codes.t3.android.ui.thread.ThreadTimelineList
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class MarkdownTextTest {
    @get:Rule val compose = createComposeRule()

    private val columns = (1..8).map { "Column $it" }
    private val wide = listOf(columns, columns.map { "---" }, columns.map { "$it value" }).joinToString("\n") { it.joinToString("|", "|", "|") }

    @Test
    fun tablesLineUpAndOnlyWideOnesTakeSidewaysSwipes() {
        var settled = 0
        compose.setContent {
            T3Theme {
                ThreadTimelineList(rememberLazyListState(), Modifier.width(360.dp), true, false, { settled++ }) {
                    item { MarkdownText("| Name | Note |\n|---|---|\n| Short | ${"Long text that wraps ".repeat(6)}|") }
                    item { MarkdownText(wide) }
                }
            }
        }
        val header = compose.onNodeWithText("Note").getUnclippedBoundsInRoot()
        val cell = compose.onNodeWithText("Long text", substring = true).getUnclippedBoundsInRoot()
        assertEquals(header.left.value, cell.left.value, 0.5f)
        assertTrue("$cell", cell.right <= 360.dp && cell.height > header.height * 2)
        assertEquals(cell.top.value, compose.onNodeWithText("Short").getUnclippedBoundsInRoot().top.value, 0.5f)

        compose.onNodeWithText("Column 8").assertIsNotDisplayed()
        val table = compose.onNodeWithText("Column 1").getUnclippedBoundsInRoot()
        // The last swipes start at the end of the table and must not reach the conversation.
        repeat(5) {
            compose.onRoot().performTouchInput {
                val y = table.top.toPx() + 20f
                swipe(Offset(320.dp.toPx(), y), Offset(40.dp.toPx(), y))
            }
        }
        compose.onNodeWithText("Column 8").assertIsDisplayed()
        compose.runOnIdle { assertEquals(0, settled) }
        compose.onNodeWithText("Long text", substring = true).performTouchInput { swipeLeft() }
        compose.runOnIdle { assertEquals(1, settled) }
    }

    @Test
    fun tappingALinkOpensItsAddress() {
        val opened = mutableListOf<String>()
        val links = object : UriHandler {
            override fun openUri(uri: String) { opened += uri }
        }
        compose.setContent {
            T3Theme { CompositionLocalProvider(LocalUriHandler provides links) { MarkdownText("Open [the file](/d/repo/a.kt:42) now") } }
        }
        compose.onNode(hasClickAction()).performClick()
        compose.runOnIdle { assertEquals(listOf("/d/repo/a.kt:42"), opened) }
    }
}
