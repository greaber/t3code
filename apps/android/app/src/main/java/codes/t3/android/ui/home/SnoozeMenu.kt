package codes.t3.android.ui.home

import android.text.format.DateFormat
import android.widget.Toast
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import codes.t3.android.protocol.DefaultSnoozePresets
import codes.t3.android.protocol.SnoozePresetSetting
import codes.t3.android.protocol.resolveSnoozePresets
import codes.t3.android.ui.theme.T3Colors
import java.time.ZonedDateTime
import java.util.Date

/** The Snooze or Wake thread entry in a thread's menu. */
@Composable
internal fun SnoozeMenuItem(row: SidebarRow, onSnooze: () -> Unit, onWake: () -> Unit) {
    if (row.shelf == Shelf.Archived || row.shelf == Shelf.Offline) return
    val snoozed = row.shelf == Shelf.Snoozed
    DropdownMenuItem(
        text = { Text(if (snoozed) "Wake thread" else "Snooze") },
        leadingIcon = { Icon(Icons.Outlined.Schedule, null, Modifier.size(18.dp)) },
        enabled = snoozed || row.canSnooze(System.currentTimeMillis()),
        onClick = if (snoozed) onWake else onSnooze,
    )
}

/** The wake times, opened in place of the thread's menu. */
@Composable
internal fun SnoozeTimesMenu(
    expanded: Boolean,
    row: SidebarRow,
    settings: List<SnoozePresetSetting>?,
    onDismiss: () -> Unit,
    onPick: (Long) -> Unit,
) {
    val context = LocalContext.current
    DropdownMenu(expanded = expanded, onDismissRequest = onDismiss, containerColor = T3Colors.SurfaceElevated) {
        val presets = remember {
            val clock = DateFormat.getTimeFormat(context)
            resolveSnoozePresets(settings ?: DefaultSnoozePresets, ZonedDateTime.now()) { clock.format(Date(it)) }
        }
        for (preset in presets) {
            DropdownMenuItem(
                text = { Text(preset.label) },
                trailingIcon = { Text(preset.whenLabel, style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted) },
                onClick = {
                    onDismiss()
                    val now = System.currentTimeMillis()
                    val wakeAt = preset.wakeAt(now)
                    val problem = when {
                        // A request or message can arrive while the times are open.
                        !row.canSnooze(now) -> "Can’t snooze: this thread is waiting for you or starting work."
                        wakeAt == null -> "That snooze time has passed. Choose another time."
                        else -> return@DropdownMenuItem onPick(wakeAt)
                    }
                    Toast.makeText(context, problem, Toast.LENGTH_LONG).show()
                },
            )
        }
    }
}
