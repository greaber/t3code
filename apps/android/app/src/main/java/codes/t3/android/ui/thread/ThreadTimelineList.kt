package codes.t3.android.ui.thread

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import codes.t3.android.R
import codes.t3.android.ui.theme.T3Colors
import kotlin.math.abs

@Composable
internal fun ThreadTimelineList(
    state: LazyListState,
    modifier: Modifier,
    canSettle: Boolean,
    settling: Boolean,
    onSettle: () -> Unit,
    content: LazyListScope.() -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val settle by rememberUpdatedState(onSettle)
    var progress by remember { mutableFloatStateOf(0f) }
    Box(modifier.pointerInput(canSettle) {
        if (!canSettle) return@pointerInput
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            val threshold = (size.width / 3f).coerceIn(96.dp.toPx(), 144.dp.toPx())
            try {
                while (true) {
                    // Give selection, code blocks and vertical scrolling first refusal.
                    val change = awaitPointerEvent().changes.singleOrNull() ?: break
                    if (change.isConsumed || change.id != down.id) break
                    val delta = change.position - down.position
                    if (progress == 0f && delta.getDistance() < viewConfiguration.touchSlop) {
                        if (!change.pressed) break
                        continue
                    }
                    val distance = -delta.x
                    if (distance < 1.5f * abs(delta.y)) break
                    if (!change.pressed) {
                        if (progress > 0f && distance >= threshold) settle()
                        break
                    }
                    change.consume()
                    val next = (distance / threshold).coerceAtMost(1f)
                    if (next == 1f && progress < 1f) haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    progress = next
                }
            } finally {
                progress = 0f
            }
        }
    }) {
        LazyColumn(
            state = state,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 14.dp, end = 14.dp, top = 10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            content = content,
        )
        if (progress > 0f || settling) {
            val ready = progress >= 1f
            val color = if (ready) MaterialTheme.colorScheme.onPrimary else T3Colors.Accent
            Row(
                modifier = Modifier.align(Alignment.CenterEnd)
                    .graphicsLayer { translationX = if (settling) 0f else (1f - progress) * size.width }
                    .padding(12.dp)
                    .background(if (ready) T3Colors.Accent else T3Colors.AccentSurface, CircleShape)
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Outlined.CheckCircle, null, tint = color)
                val label = when {
                    settling -> R.string.thread_settling
                    ready -> R.string.thread_release_to_settle
                    else -> R.string.thread_settle
                }
                Text(stringResource(label), style = MaterialTheme.typography.labelLarge, color = color)
            }
        }
    }
}
