package codes.t3.android.ui.review

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import codes.t3.android.sync.WorkspaceQueries
import codes.t3.android.ui.components.MarkdownLink
import codes.t3.android.ui.theme.T3Theme
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class FileBrowserTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun bothBackActionsRestoreTheListingAfterFailedAndSuccessfulPreviews() {
        var listings = 0
        val queries = WorkspaceQueries { method, payload ->
            if (method == "projects.listEntries") {
                listings++
                Json.parseToJsonElement(
                    """{"entries":[{"kind":"file","path":"bad.png"},{"kind":"file","path":"src/a.txt"},
                        {"kind":"file","path":"large.txt"}],"truncated":true}""",
                )
            } else {
                when (payload.getValue("relativePath").jsonPrimitive.content) {
                    "bad.png" -> error("Cannot preview binary files")
                    "src/a.txt" -> Json.parseToJsonElement("""{"contents":"Hello","truncated":false}""")
                    "large.txt" -> buildJsonObject {
                        put("contents", "First part\n".padEnd(1_048_576, 'x'))
                        put("truncated", true)
                    }
                    else -> error("Unexpected path")
                }
            }
        }
        compose.setContent {
            T3Theme { FileBrowser("/project", "Files", queries) { error("Left the listing") } }
        }
        compose.onNodeWithText("bad.png").performClick()
        compose.onNodeWithText("Cannot preview binary files").assertIsDisplayed()
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithText("File list truncated", substring = true).assertIsDisplayed()
        compose.onNodeWithText("src/a.txt").performClick()
        compose.onNodeWithText("Hello").assertIsDisplayed()
        compose.runOnIdle { compose.activity.onBackPressedDispatcher.onBackPressed() }
        compose.onNodeWithText("large.txt").performClick()
        compose.onNodeWithText("Preview truncated", substring = true).assertIsDisplayed()
        compose.onNodeWithText("First part").assertIsDisplayed()
        compose.runOnIdle { assertEquals(1, listings) }
    }

    @Test
    fun aLinkedFileOpensAtItsLine() {
        val queries = WorkspaceQueries { _, payload ->
            assertEquals("/other/a.kt", payload.getValue("relativePath").jsonPrimitive.content)
            buildJsonObject {
                put("contents", (1..500).joinToString("\n") { "Line $it" })
                put("truncated", false)
            }
        }
        compose.setContent { T3Theme { LinkedFile("/project", MarkdownLink.File("/other/a.kt", 300), queries) {} } }
        compose.onNodeWithText("a.kt").assertIsDisplayed()
        compose.onNodeWithText("Line 300").assertIsDisplayed()
        compose.onNodeWithText("Line 1").assertDoesNotExist()
    }
}
