package codes.t3.android.ui.home

import android.text.format.DateFormat
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.platform.app.InstrumentationRegistry
import codes.t3.android.data.SidebarInfo
import codes.t3.android.data.ThreadListRow
import codes.t3.android.protocol.SNOOZE_INDEFINITELY
import codes.t3.android.protocol.SnoozePresetSetting
import codes.t3.android.ui.theme.T3Theme
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.util.Date
import kotlinx.coroutines.flow.MutableStateFlow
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
        var row = ready
        var open by mutableStateOf(true)
        val picks = mutableListOf<Long>()
        compose.setContent {
            T3Theme { SnoozeTimesMenu(open, "phone", MutableStateFlow(emptyMap()), { row }, { open = false }) { picks.add(it) } }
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

    @Test fun openTimesFollowNewSettingsAndAQuickReopenShowsCurrentTimes() {
        var now = Instant.parse("2026-12-22T14:30:00Z")
        val clock = object : Clock() {
            override fun instant() = now
            override fun getZone(): ZoneId = ZoneId.systemDefault()
            override fun withZone(zone: ZoneId) = this
        }
        val presets = MutableStateFlow(mapOf("phone" to listOf(SnoozePresetSetting.After(60))))
        var open by mutableStateOf(true)
        compose.setContent {
            T3Theme { SnoozeTimesMenu(open, "phone", presets, { null }, { open = false }, clock) {} }
        }
        compose.onNodeWithText("In 1 hour").assertExists()
        presets.value = mapOf("phone" to listOf(SnoozePresetSetting.After(120)))
        compose.onNodeWithText("In 2 hours").assertExists()
        compose.onNodeWithText("In 1 hour").assertDoesNotExist()

        val format = DateFormat.getTimeFormat(InstrumentationRegistry.getInstrumentation().targetContext)
        fun shown() = format.format(Date.from(now.plusSeconds(7_200)))
        val before = shown()
        compose.onNodeWithText(before).assertExists()
        compose.mainClock.autoAdvance = false
        compose.runOnUiThread { open = false }
        compose.mainClock.advanceTimeByFrame()
        compose.onNodeWithText("In 2 hours").assertExists()
        now = now.plusSeconds(300)
        compose.runOnUiThread { open = true }
        compose.mainClock.autoAdvance = true
        compose.onNodeWithText(shown()).assertExists()
        compose.onNodeWithText(before).assertDoesNotExist()
    }
}
