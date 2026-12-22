package codes.t3.android.protocol

import java.time.DayOfWeek
import java.time.LocalTime
import java.time.ZonedDateTime
import java.time.format.TextStyle
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAdjusters
import java.util.Locale
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

// Mirrors client-runtime's threadSettled.ts.

/** 9999-12-31T23:59:59Z. The thread stays snoozed until woken by hand. */
internal const val SNOOZE_INDEFINITELY = 253_402_300_799_000L

internal sealed interface SnoozePresetSetting {
    data class After(val minutes: Int) : SnoozePresetSetting

    /** [day] is "today", "tomorrow" or a weekday, meaning its next occurrence after today. */
    data class At(val day: String, val time: LocalTime) : SnoozePresetSetting
}

internal val DefaultSnoozePresets = listOf(
    SnoozePresetSetting.After(60),
    SnoozePresetSetting.After(180),
    SnoozePresetSetting.At("today", LocalTime.of(18, 0)),
    SnoozePresetSetting.At("tomorrow", LocalTime.of(9, 0)),
    SnoozePresetSetting.At("monday", LocalTime.of(9, 0)),
)

private val snoozeDays = setOf("today", "tomorrow") + DayOfWeek.entries.map { it.name.lowercase() }

/** Null when the server predates the setting. An empty list means every preset was removed. */
internal fun parseSnoozePresets(settings: JsonObject): List<SnoozePresetSetting>? =
    (settings["snoozePresets"] as? JsonArray)?.mapNotNull { row ->
        fun string(key: String) = ((row as? JsonObject)?.get(key) as? JsonPrimitive)?.contentOrNull
        when (string("kind")) {
            "after" -> string("minutes")?.toIntOrNull()?.let(SnoozePresetSetting::After)
            "at" -> {
                val day = string("day")?.takeIf { it in snoozeDays }
                val time = string("time")?.let { runCatching { LocalTime.parse(it) }.getOrNull() }
                if (day != null && time != null) SnoozePresetSetting.At(day, time) else null
            }
            else -> null
        }
    }

internal data class SnoozePreset(
    val label: String,
    val whenLabel: String,
    val until: Long,
    private val minutes: Int? = null,
) {
    /** A duration counts from the pick. A set time stays as shown, or is null once it has passed. */
    fun wakeAt(now: Long): Long? = minutes?.let { now + it * 60_000L } ?: until.takeIf { it > now }
}

/** The snooze menu in [now]'s time zone: soonest first, one row per wake minute. */
internal fun resolveSnoozePresets(
    settings: List<SnoozePresetSetting>,
    now: ZonedDateTime,
    formatTime: (Long) -> String,
): List<SnoozePreset> = settings.mapNotNull { it.resolve(now, formatTime) }
    .sortedBy { it.until / 60_000 }
    .distinctBy { it.until / 60_000 } + SnoozePreset("Indefinitely", "", SNOOZE_INDEFINITELY)

private fun SnoozePresetSetting.resolve(now: ZonedDateTime, formatTime: (Long) -> String): SnoozePreset? {
    val today = now.toLocalDate()
    val wake: ZonedDateTime
    val label: String
    // Durations and "Next week" don't name the wake day, so a wake on another day shows it.
    val namesDay: Boolean
    when (this) {
        is SnoozePresetSetting.After -> {
            wake = now.plusMinutes(minutes.toLong())
            val (count, unit) = when {
                minutes % (24 * 60) == 0 -> minutes / (24 * 60) to "day"
                minutes % 60 == 0 -> minutes / 60 to "hour"
                else -> minutes to "minute"
            }
            label = "In $count $unit${if (count == 1) "" else "s"}"
            namesDay = false
        }
        is SnoozePresetSetting.At -> {
            val date = when (day) {
                "today" -> today
                "tomorrow" -> today.plusDays(1)
                else -> today.with(TemporalAdjusters.next(DayOfWeek.valueOf(day.uppercase())))
            }
            wake = date.atTime(time).atZone(now.zone)
            if (!wake.isAfter(now)) return null
            val daysAhead = ChronoUnit.DAYS.between(today, date).toInt()
            val weekday = date.dayOfWeek.getDisplayName(TextStyle.FULL, Locale.ENGLISH)
            label = when {
                daysAhead == 0 && time.hour < 12 -> "This morning"
                daysAhead == 0 && time.hour < 17 -> "This afternoon"
                daysAhead == 0 -> "This evening"
                daysAhead == 1 -> "Tomorrow"
                day == "monday" -> "Next week"
                daysAhead == 7 -> "Next $weekday"
                else -> weekday
            }
            namesDay = label != "Next week"
        }
    }
    val until = wake.toInstant().toEpochMilli()
    val time = formatTime(until)
    val weekday = wake.dayOfWeek.getDisplayName(TextStyle.SHORT, Locale.getDefault())
    return SnoozePreset(
        label = label,
        whenLabel = if (namesDay || wake.toLocalDate() == today) time else "$weekday $time",
        until = until,
        minutes = (this as? SnoozePresetSetting.After)?.minutes,
    )
}

internal fun snoozeWakeLabel(until: Long, now: Long): String {
    if (until >= SNOOZE_INDEFINITELY) return "∞"
    if (until <= now) return "now"
    val minutes = maxOf(1, until / 60_000 - now / 60_000)
    return when {
        minutes < 60 -> "${minutes}m"
        minutes < 24 * 60 -> "${(minutes + 59) / 60}h"
        else -> "${(minutes + 24 * 60 - 1) / (24 * 60)}d"
    }
}

/** The label as clock minutes pass. Ends at the wake, or at once for an indefinite snooze. */
internal fun snoozeWakeLabels(until: Long, clock: () -> Long = System::currentTimeMillis) = flow {
    while (true) {
        val now = clock()
        emit(snoozeWakeLabel(until, now))
        if (until <= now || until >= SNOOZE_INDEFINITELY) break
        delay(60_000 - now % 60_000)
    }
}
