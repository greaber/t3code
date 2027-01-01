package codes.t3.android.ui.home

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import codes.t3.android.data.EnvironmentSummary
import codes.t3.android.data.SidebarInfo
import codes.t3.android.data.ThreadListRow
import codes.t3.android.protocol.HeldWork
import codes.t3.android.protocol.InboxLine
import codes.t3.android.protocol.InboxStatus
import codes.t3.android.sync.MirrorRoutes
import codes.t3.android.ui.theme.T3Theme
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class ThreadRowCardTest {
    @get:Rule val compose = createComposeRule()
    private val now = 40 * 60_000L

    @Test fun newsSitsBesideTheTimeUnlessALabelSaysMoreAndAFactReplacesWaiting() {
        val news = ThreadListRow(
            "phone", "root", "p", "Title", "completed", null, null, false, null, false,
            null, null, null, null, false, updatedAt = now, lastVisitedAt = 60_000,
            sidebar = SidebarInfo(completedAt = 9 * 60_000L, activityAt = 9 * 60_000L, sidebarStatus = "completed",
                lastOpenedAt = 8 * 60_000L, inboxStatus = InboxStatus()),
        )
        var thread by mutableStateOf(news)
        val dismissed = mutableListOf<InboxLine>()
        compose.setContent {
            T3Theme {
                val row = SidebarOrder().arrange(listOf(thread), MirrorRoutes(setOf("phone")), setOf("phone"), now).rows.single()
                ThreadRowCard(
                    row, now, {}, null, EnvironmentSummary("phone", "Phone", "connected"), false, {}, {}, {}, {}, { dismissed += it },
                    MutableStateFlow(emptyMap()), { row }, {}, {},
                )
            }
        }
        fun shows(vararg texts: String) = texts.forEach { compose.onNodeWithText(it, useUnmergedTree = true).assertExists(it) }
        fun hides(vararg texts: String) = texts.forEach { compose.onNodeWithText(it, useUnmergedTree = true).assertDoesNotExist() }

        shows("New", "31m", "Ready to settle", "Opened 32m ago")
        compose.runOnIdle { thread = news.copy(status = "failed", sidebar = news.sidebar.copy(sidebarStatus = "failed")) }
        shows("Failed", "31m")
        hides("New", "Ready to settle")
        val idle = news.copy(sidebar = news.sidebar.copy(sidebarStatus = "idle", lastOpenedAt = 0L))
        compose.runOnIdle { thread = idle.copy(sidebar = idle.sidebar.copy(heldWork = HeldWork(agents = 2))) }
        shows("New", "Waiting for 2 agents", "Not opened yet")
        hides("Waiting", "Working")
        compose.runOnIdle { thread = idle.copy(sidebar = idle.sidebar.copy(lastOpenedAt = null)) }
        shows("Waiting", "31m")
        hides("New", "Not opened yet")
        val question = news.copy(hasPendingRequest = true, pendingRequestKind = "user_input")
        compose.runOnIdle { thread = question }
        shows("Needs input")
        val asked = question.copy(sidebar = news.sidebar.copy(questions = listOf("Which region?")))
        compose.runOnIdle { thread = asked }
        shows("For you: Which region?")
        hides("Needs input")
        // A prompt is answered or closed in the thread, but the agent's own lines can go.
        compose.onNodeWithContentDescription("Dismiss: For you: Which region?").assertDoesNotExist()
        compose.runOnIdle { thread = news.copy(sidebar = news.sidebar.copy(inboxStatus = InboxStatus(followUps = listOf("Tidy up")))) }
        compose.onNodeWithContentDescription("Dismiss: Follow-up: Tidy up").performClick()
        assertEquals(listOf(InboxLine(InboxLine.Kind.FollowUp, "Tidy up")), dismissed)
        // A snoozed card has no lines, so it keeps the label.
        compose.runOnIdle { thread = asked.copy(sidebar = asked.sidebar.copy(questionAt = 1, snoozedAt = 2, snoozedUntil = now * 2)) }
        shows("Needs input")
        hides("For you: Which region?")
    }
}
