package codes.t3.android.ui.thread

import android.util.LruCache
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import codes.t3.android.data.OutboxEntity

internal data class ReadingPosition(val key: String, val offset: Int)

// Keep only positions away from the end. A new visit otherwise opens at the latest content.
internal class ThreadScrollPositions : LruCache<Pair<String, String>, ReadingPosition>(100)

internal class ThreadScrollState(index: Int, position: ReadingPosition?) : NestedScrollConnection {
    val list = LazyListState(index, position?.offset ?: 0)
    var following by mutableStateOf(position == null)
        private set

    override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
        if (consumed.y > 0f) pauseFollowing()
        if (consumed.y < 0f && !list.canScrollForward) following = true
        return Offset.Zero
    }

    fun pauseFollowing() {
        following = false
    }

    suspend fun showRequest(index: Int) {
        pauseFollowing()
        list.scrollToItem(index)
        following = !list.canScrollForward
    }

    fun jumpToBottom() {
        following = true
        list.requestScrollToItem((list.layoutInfo.totalItemsCount - 1).coerceAtLeast(0))
    }

    suspend fun followBottom() {
        // Changes to a single reply, the keyboard or an approval can move the
        // bottom without changing the last message ID.
        snapshotFlow { if (list.isScrollInProgress) null else list.layoutInfo }.collect { layout ->
            if (layout == null || layout.totalItemsCount == 0) return@collect
            if (!list.canScrollForward) {
                following = true
            } else if (following) {
                list.requestScrollToItem(layout.totalItemsCount - 1)
            }
        }
    }
}

@Composable
internal fun rememberThreadScroll(
    positions: ThreadScrollPositions,
    envId: String,
    threadId: String,
    timeline: ThreadTimeline,
    outbox: List<OutboxEntity>,
    headerSize: Int,
): ThreadScrollState {
    val key = remember(envId, threadId) { envId to threadId }
    val count = timeline.entries.size + timeline.pendingRequests.size + outbox.size
    // Wait for Room's first rows before choosing the initial position. Header and
    // message counts can change on subsequent syncs without starting a new visit.
    val scroll = remember(key, count > 0) {
        val saved = if (count > 0) positions.get(key) else null
        val index = saved?.let { timeline.indexOfPosition(it.key, outbox) } ?: -1
        if (index >= 0) ThreadScrollState(index + headerSize, saved)
        else ThreadScrollState(count + headerSize, null)
    }
    if (count == 0) return scroll

    val list = scroll.list
    DisposableEffect(scroll) {
        onDispose {
            val row = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key != "older" }
            val rowKey = row?.key as? String
            if (!scroll.following && list.canScrollForward && rowKey != null) {
                positions.put(key, ReadingPosition(rowKey, -row.offset))
            } else {
                positions.remove(key)
            }
        }
    }
    LaunchedEffect(scroll) { scroll.followBottom() }
    return scroll
}

private fun ThreadTimeline.indexOfPosition(key: String, outbox: List<OutboxEntity>): Int {
    val entry = entries.indexOfHistoryAnchor(key)
    if (entry >= 0) return entry
    val request = pendingRequests.indexOfFirst { "req:${it.requestId}" == key }
    if (request >= 0) return entries.size + request
    val queued = outbox.indexOfFirst { "outbox:${it.commandId}" == key }
    return if (queued >= 0) entries.size + pendingRequests.size + queued else -1
}
