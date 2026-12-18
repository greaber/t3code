package codes.t3.android.ui.thread

import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.ui.theme.T3Colors
import codes.t3.android.ui.theme.T3Theme
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test

class QuestionCardTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun longOptionsKeepTheirCornersClearAndScrollThroughSubmission() {
        val question = "Which build should we run on the next release? ".repeat(14).trim()
        val options = (1..4).associate { index ->
            "Build $index with all the recommended settings" to
                "Option $index. " + "This includes the complete debug information. ".repeat(7).trim()
        }
        val json = options.entries.joinToString { (label, description) ->
            """{"label":"$label","description":"$description"}"""
        }
        val request = PendingRequestEntity(
            "env", "thread", "req", "user_input", "Agent Question", null, null,
            """{"questions":[{"id":"q","question":"$question","options":[$json]}]}""", "pending", 1,
        )
        var submitted: JsonObject? = null
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale = 1.8f)) {
                T3Theme {
                    LazyColumn(Modifier.width(320.dp).height(480.dp)) {
                        item {
                            PendingRequestCard(
                                request = request,
                                submitting = false,
                                onDismissQuestion = {},
                                onReload = {},
                                onApprove = {},
                                onAnswerQuestions = { submitted = it },
                            )
                        }
                    }
                }
            }
        }

        fun read(text: String) {
            val node = compose.onNodeWithText(text, useUnmergedTree = true)
            node.performScrollTo().assertIsDisplayed()
            val layouts = mutableListOf<TextLayoutResult>()
            node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
            val layout = layouts.single()
            assertFalse(layout.hasVisualOverflow)
            assertEquals(text.length, layout.getLineEnd(layout.lineCount - 1))
        }
        read(question)
        for ((label, description) in options) {
            read(label)
            compose.onNodeWithText(label).performSemanticsAction(SemanticsActions.OnClick) { it() }
            // Text layout alone cannot see a parent pill cutting off the start of the first line.
            val image = compose.onNodeWithText(label, useUnmergedTree = true).captureToImage()
            assertEquals(T3Colors.AccentSurface.toArgb(), image.toPixelMap()[1, 1].toArgb())
            read(description)
        }
        compose.onNodeWithContentDescription("Custom answer").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Submit Answer").performScrollTo().assertIsDisplayed().performClick()
        compose.runOnIdle { assertEquals(JsonPrimitive(options.keys.last()), submitted?.get("q")) }
    }
}
