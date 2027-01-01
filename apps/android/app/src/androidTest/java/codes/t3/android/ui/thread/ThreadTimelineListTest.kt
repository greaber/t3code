package codes.t3.android.ui.thread

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeRight
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class ThreadTimelineListTest {
    @get:Rule val compose = createComposeRule()

    @Test fun onlyACompletedLeftSwipeOnTheConversationSettles() {
        var enabled by mutableStateOf(false)
        var settled = 0
        compose.setContent {
            ThreadTimelineList(rememberLazyListState(), Modifier.fillMaxSize(), enabled, false, { settled++ }) {
                item {
                    Box(Modifier.fillMaxWidth().testTag("code").horizontalScroll(rememberScrollState())) {
                        Box(Modifier.width(2000.dp).height(72.dp))
                    }
                }
                item { Box(Modifier.fillMaxWidth().height(160.dp).testTag("reply")) }
                item { Box(Modifier.height(2000.dp)) }
            }
        }
        val reply = compose.onNodeWithTag("reply")
        reply.performTouchInput { swipeLeft() }
        compose.runOnIdle { enabled = true }
        compose.onNodeWithTag("code").performTouchInput { swipeLeft() }
        reply.performTouchInput { swipeRight() }
        reply.performTouchInput { swipe(center, center.copy(x = width * .4f)) }
        reply.performTouchInput {
            down(centerRight)
            moveTo(centerLeft)
            moveTo(centerRight)
            up()
        }
        reply.performTouchInput {
            down(centerRight)
            moveTo(centerLeft)
            cancel()
        }
        reply.performTouchInput {
            down(centerRight)
            moveTo(center)
            moveTo(centerLeft.copy(y = center.y + width))
            up()
        }
        compose.runOnIdle { assertEquals(0, settled) }
        reply.performTouchInput { swipeLeft() }
        reply.performTouchInput { swipe(centerRight, topLeft) }
        reply.performTouchInput { swipeUp() }
        compose.runOnIdle { assertEquals(2, settled) }
    }
}
