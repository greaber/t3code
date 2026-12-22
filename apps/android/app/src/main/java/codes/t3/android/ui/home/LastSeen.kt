package codes.t3.android.ui.home

import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.MarkEmailUnread
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flow

internal fun lastSeenLabel(seenAt: Long, now: Long): String {
    val minutes = (now - seenAt) / 60_000
    return when {
        minutes < 1 -> "Seen just now"
        minutes < 60 -> "Seen ${minutes}m ago"
        minutes < 24 * 60 -> "Seen ${minutes / 60}h ago"
        else -> "Seen ${minutes / (24 * 60)}d ago"
    }
}

/** The label as it changes, so an idle list stays current. */
internal fun lastSeenLabels(seenAt: Long, clock: () -> Long = System::currentTimeMillis) = flow {
    while (true) {
        val now = clock()
        emit(lastSeenLabel(seenAt, now))
        delay(60_000 - Math.floorMod(now - seenAt, 60_000L))
    }
}

/** The Mark unread entry in a thread's menu, where it would change something. */
@Composable
internal fun MarkUnreadMenuItem(row: SidebarRow, marksWorkingUnread: StateFlow<Map<String, Boolean>>, onMarkUnread: () -> Unit) {
    val whileWorking = marksWorkingUnread.collectAsStateWithLifecycle().value[row.thread.environmentId] == true
    if (!row.canMarkUnread(whileWorking)) return
    DropdownMenuItem(
        text = { Text("Mark unread") },
        leadingIcon = { Icon(Icons.Outlined.MarkEmailUnread, null, Modifier.size(18.dp)) },
        onClick = onMarkUnread,
    )
}
