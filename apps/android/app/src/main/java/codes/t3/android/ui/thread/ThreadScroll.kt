package codes.t3.android.ui.thread

import android.util.LruCache
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import codes.t3.android.data.OutboxEntity

internal data class ReadingPosition(
    val key: String,
    val offset: Int,
    val workExpansion: Map<String, Boolean>,
)

internal class ThreadScrollPositions {
    private val saved = LruCache<Pair<String, String>, ReadingPosition>(100)
    // NavHost can reopen a thread while the previous screen is still fading out.
    private val active = mutableMapOf<Pair<String, String>, ThreadScrollState>()

    fun restore(key: Pair<String, String>): ReadingPosition? {
        val current = active[key] ?: return saved.get(key)
        return current.readingPosition()
    }

    fun enter(key: Pair<String, String>, scroll: ThreadScrollState) {
        active[key] = scroll
    }

    fun leave(key: Pair<String, String>, scroll: ThreadScrollState) {
        if (!active.remove(key, scroll)) return
        val position = scroll.readingPosition()
        if (position == null) saved.remove(key) else saved.put(key, position)
    }
}

internal class ThreadScrollState(index: Int, private val position: ReadingPosition?) : NestedScrollConnection {
    val list = LazyListState(index, position?.offset ?: 0)
    // The pixel offset inside a work group is meaningful only with the same steps open.
    private val workExpansion = mutableStateMapOf<String, Boolean>().apply {
        if (position != null) putAll(position.workExpansion)
    }
    private var reviewingRequest = position?.key?.let { it.startsWith("req:") || it.startsWith("card:") } == true
    var following by mutableStateOf(position == null)
        private set

    override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
        if (consumed.y > 0f) {
            reviewingRequest = false
            following = false
        }
        if (consumed.y < 0f && !list.canScrollForward) following = true
        return Offset.Zero
    }

    fun readingPosition(): ReadingPosition? {
        val visible = list.layoutInfo.visibleItemsInfo
        if (visible.isEmpty()) return position
        if (following || !list.canScrollForward) return null
        val row = visible.firstOrNull { it.key != "older" } ?: return null
        val key = row.key as? String ?: return null
        return ReadingPosition(key, -row.offset, workExpansion.toMap())
    }

    fun isExpanded(key: String) = workExpansion[key]

    fun setExpanded(key: String, expanded: Boolean, hasContent: Boolean = true, groupKey: String? = null) {
        if (expanded && hasContent) following = false
        // A newly formed group may be open only because this step was expanded.
        if (groupKey != null) workExpansion[groupKey] = true
        workExpansion[key] = expanded
    }

    suspend fun showRequest(index: Int) {
        reviewingRequest = true
        following = false
        list.scrollToItem(index)
        following = !list.canScrollForward
    }

    fun finishReview() {
        // Removing a tall card can leave its old index in the middle of a new reply.
        if (reviewingRequest) jumpToBottom()
    }

    fun jumpToBottom() {
        reviewingRequest = false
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
    userCardId: String? = null,
): ThreadScrollState {
    val key = remember(envId, threadId) { envId to threadId }
    val cardCount = if (userCardId == null) 0 else 1
    val count = timeline.entries.size + timeline.pendingRequests.size + outbox.size + cardCount
    // Wait for Room's first rows before choosing the initial position. Header and
    // message counts can change on subsequent syncs without starting a new visit.
    val scroll = remember(key, count > 0) {
        val saved = if (count > 0) positions.restore(key) else null
        val index = saved?.let { timeline.indexOfPosition(it.key, outbox, userCardId) } ?: -1
        if (index >= 0) ThreadScrollState(index + headerSize, saved)
        else ThreadScrollState(count + headerSize, null)
    }
    if (count == 0) return scroll

    DisposableEffect(scroll) {
        positions.enter(key, scroll)
        onDispose { positions.leave(key, scroll) }
    }
    LaunchedEffect(scroll, timeline.pendingRequests.isEmpty(), userCardId) {
        if (timeline.pendingRequests.isEmpty() && userCardId == null) scroll.finishReview()
    }
    LaunchedEffect(scroll) { scroll.followBottom() }
    return scroll
}

private fun ThreadTimeline.indexOfPosition(key: String, outbox: List<OutboxEntity>, cardId: String?): Int {
    val entry = entries.indexOfHistoryAnchor(key)
    if (entry >= 0) return entry
    if (cardId != null && key == "card:$cardId") return entries.size
    val afterCards = entries.size + if (cardId == null) 0 else 1
    val request = pendingRequests.indexOfFirst { "req:${it.requestId}" == key }
    if (request >= 0) return afterCards + request
    val queued = outbox.indexOfFirst { "outbox:${it.commandId}" == key }
    return if (queued >= 0) afterCards + pendingRequests.size + queued else -1
}
