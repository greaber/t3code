package codes.t3.android.ui.home

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import codes.t3.android.data.SidebarInfo
import codes.t3.android.data.ThreadListRow
import codes.t3.android.protocol.SNOOZE_INDEFINITELY
import codes.t3.android.ui.theme.T3Theme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class SnoozeTimesMenuTest {
    @get:Rule val compose = createComposeRule()

    @Test fun aRequestThatArrivesWhileTheTimesAreOpenStopsTheSnooze() {
        val thread = ThreadListRow(
            "phone", "root", "p", "Title", "completed", null, null, false, null, false,
            null, null, null, null, false, updatedAt = 900,
        )
        val ready = SidebarRow(thread, Shelf.Active, 900, emptyList(), false, false, false)
        var row by mutableStateOf(ready)
        var open by mutableStateOf(true)
        val picks = mutableListOf<Long>()
        compose.setContent {
            T3Theme { SnoozeTimesMenu(open, row, null, { open = false }) { picks.add(it) } }
        }
        val blocked = listOf(
            ready.copy(childRequest = true),
            ready.copy(thread = thread.copy(sidebar = SidebarInfo(hasGuestRequest = true))),
            ready.copy(thread = thread.copy(hasPendingRequest = true, pendingRequestKind = "command_approval")),
        )
        for (next in blocked) {
            compose.runOnIdle { row = ready; open = true }
            compose.onNodeWithText("Indefinitely").assertExists()
            compose.runOnIdle { row = next }
            compose.onNodeWithText("Indefinitely").performClick()
            compose.runOnIdle {
                assertEquals(false, open)
                assertEquals(emptyList<Long>(), picks)
            }
        }
        compose.runOnIdle { row = ready; open = true }
        compose.onNodeWithText("Indefinitely").performClick()
        compose.runOnIdle { assertEquals(listOf(SNOOZE_INDEFINITELY), picks) }
    }
}
