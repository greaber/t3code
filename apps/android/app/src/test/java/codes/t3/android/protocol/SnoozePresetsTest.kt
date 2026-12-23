package codes.t3.android.protocol

import java.time.Instant
import java.time.ZonedDateTime
import java.util.Locale
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class SnoozePresetsTest {
    private val locale = Locale.getDefault()

    @Before fun useEnglishWeekdays() = Locale.setDefault(Locale.US)

    @After fun restoreLocale() = Locale.setDefault(locale)

    private fun menu(now: String, settings: List<SnoozePresetSetting> = DefaultSnoozePresets): List<String> {
        val at = ZonedDateTime.parse(now)
        return resolveSnoozePresets(settings, at) { Instant.ofEpochMilli(it).atZone(at.zone).toLocalTime().toString() }
            .map { "${it.label}|${it.whenLabel}|${Instant.ofEpochMilli(it.until)}" }
    }

    private fun parse(presets: String) =
        parseSnoozePresets(Json.parseToJsonElement("""{"snoozePresets":$presets}""").jsonObject)!!

    private val indefinitely = "Indefinitely||9999-12-31T23:59:59Z"

    @Test fun defaultsResolveInThePhonesTimeZoneAndShowTheDayOnlyWhenTheLabelDoesNot() {
        // A Tuesday
        assertEquals(
            listOf(
                "In 1 hour|15:30|2026-12-22T22:30:00Z",
                "In 3 hours|17:30|2026-12-23T00:30:00Z",
                "This evening|18:00|2026-12-23T01:00:00Z",
                "Tomorrow|09:00|2026-12-23T16:00:00Z",
                "Next week|Mon 09:00|2026-12-28T16:00:00Z",
                indefinitely,
            ),
            menu("2026-12-22T14:30:00-07:00[America/Denver]"),
        )
    }

    @Test fun passedTimesAreLeftOutAndPresetsForTheSameMinuteShowOnce() {
        // Sunday evening: today's 18:00 has passed, and tomorrow is the Monday option.
        assertEquals(
            listOf(
                "In 1 hour|Mon 00:00|2026-12-28T00:00:00Z",
                "In 3 hours|Mon 02:00|2026-12-28T02:00:00Z",
                "Tomorrow|09:00|2026-12-28T09:00:00Z",
                indefinitely,
            ),
            menu("2026-12-27T23:00:00Z[UTC]"),
        )
    }

    @Test fun setTimesKeepTheirClockTimeAcrossDaylightSaving() {
        // Clocks go forward at 02:00 on Sunday 2026-03-08, so 09:00 is only 9.5 hours away.
        val tomorrow = menu("2026-03-07T22:30:00-08:00[America/Los_Angeles]").single { it.startsWith("Tomorrow") }
        assertEquals("Tomorrow|09:00|2026-03-08T16:00:00Z", tomorrow)
    }

    @Test fun customPresetsFromServerSettingsReplaceTheDefaults() {
        val settings = parse(
            """[{"kind":"at","day":"friday","time":"17:15"},{"kind":"at","day":"tuesday","time":"08:00"},
                {"kind":"after","minutes":90},{"kind":"after","minutes":2880},{"kind":"at","day":"today","time":"15:00"},
                {"kind":"someday"},{"kind":"at","day":"tomorrow","time":"25:00"}]""",
        )
        assertEquals(
            listOf(
                "This afternoon|15:00|2026-12-22T15:00:00Z",
                "In 90 minutes|16:00|2026-12-22T16:00:00Z",
                "In 2 days|Thu 14:30|2026-12-24T14:30:00Z",
                "Friday|17:15|2026-12-25T17:15:00Z",
                "Next Tuesday|08:00|2026-12-29T08:00:00Z",
                indefinitely,
            ),
            menu("2026-12-22T14:30:00Z[UTC]", settings),
        )
        assertEquals(listOf(indefinitely), menu("2026-12-22T14:30:00Z[UTC]", parse("[]")))
        assertEquals(null, parseSnoozePresets(Json.parseToJsonElement("{}").jsonObject))
    }

    @Test fun durationsCountFromThePickWhileSetTimesStayAsShownUntilTheyPass() {
        val opened = ZonedDateTime.parse("2026-12-22T17:50:00Z[UTC]")
        val presets = resolveSnoozePresets(DefaultSnoozePresets, opened) { "" }.associateBy { it.label }
        val later = opened.plusMinutes(5).toInstant().toEpochMilli()
        assertEquals(later + 3_600_000, presets.getValue("In 1 hour").wakeAt(later))
        val evening = presets.getValue("This evening")
        assertEquals(evening.until, evening.wakeAt(later))
        assertEquals(null, evening.wakeAt(evening.until))
        assertEquals(SNOOZE_INDEFINITELY, presets.getValue("Indefinitely").wakeAt(later))
    }

    @Test fun commandsMatchTheServersSnoozeContract() {
        fun fields(until: Long?) = T3Commands.snoozeThread("thread", until, "s1").mapValues { it.value.jsonPrimitive.content }
        val snooze = fields(Instant.parse("2026-12-23T16:00:00Z").toEpochMilli())
        assertTrue(snooze.getValue("commandId").startsWith("cmd:"))
        assertEquals(
            mapOf("type" to "thread.snooze", "threadId" to "thread", "snoozedUntil" to "2026-12-23T16:00:00Z",
                "seenSuggestionId" to "s1"),
            snooze - "commandId",
        )
        assertEquals("9999-12-31T23:59:59Z", fields(SNOOZE_INDEFINITELY)["snoozedUntil"])
        assertEquals(
            mapOf("type" to "thread.unsnooze", "threadId" to "thread", "reason" to "user"),
            fields(null) - "commandId",
        )
    }

    @Test fun wakeLabelsRoundUpAndNeverShowTheIndefiniteDate() {
        val minute = 60_000L
        assertEquals(
            listOf("now", "1m", "59m", "1h", "3h", "24h", "1d", "6d"),
            listOf(0L, 1L, 59L, 60L, 121L, 24 * 60L - 1, 24 * 60L, 5 * 24 * 60L + 1)
                .map { snoozeWakeLabel(it * minute + minute, minute) },
        )
        assertEquals("∞", snoozeWakeLabel(SNOOZE_INDEFINITELY, minute))
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun anIdleCountdownChangesOnTheMinuteAndEndsAtTheWakeOrAtOnceWhenIndefinite() = runTest {
        // Snoozed 20 seconds into a minute, waking 20 seconds into the third minute after it.
        val start = 20_000L
        val seen = snoozeWakeLabels(start + 3 * 60_000) { start + currentTime }.map { currentTime to it }.toList()
        assertEquals(
            listOf(0L to "3m", 40_000L to "2m", 100_000L to "1m", 160_000L to "1m", 220_000L to "now"),
            seen,
        )
        val from = currentTime
        assertEquals(listOf("∞"), snoozeWakeLabels(SNOOZE_INDEFINITELY) { start }.toList())
        assertEquals("never ticks", from, currentTime)
    }
}
