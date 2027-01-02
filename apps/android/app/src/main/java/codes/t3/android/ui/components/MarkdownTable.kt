package codes.t3.android.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import codes.t3.android.ui.theme.T3Colors

/**
 * Picks column widths for a table shown [available] wide. Columns wrap and shrink to their longest word,
 * within [readable]. If they still don't fit, the table gets wider than [available] and scrolls sideways,
 * with no column wrapping wider than [widest].
 */
internal fun tableColumnWidths(
    longestWord: List<Int>,
    singleLine: List<Int>,
    available: Int,
    readable: IntRange,
    widest: Int,
): List<Int> {
    val spare = available - singleLine.sum()
    if (spare >= 0) return singleLine.spread(spare, singleLine)
    val narrowest = singleLine.zip(longestWord) { line, word -> minOf(line, word.coerceIn(readable)) }
    val room = available - narrowest.sum()
    if (room >= 0) return narrowest.spread(room, singleLine.zip(narrowest, Int::minus))
    return singleLine.zip(narrowest) { line, least -> line.coerceIn(least, maxOf(least, widest)) }
}

/** Shares out [extra] by [weights], with the rounding left over going to the last column. */
private fun List<Int>.spread(extra: Int, weights: List<Int>): List<Int> {
    val total = weights.sum().coerceAtLeast(1)
    val widths = zip(weights) { width, weight -> width + (extra.toLong() * weight / total).toInt() }
    return widths.dropLast(1) + (widths.last() + sum() + extra - widths.sum())
}

@Composable
internal fun MarkdownTable(table: MarkdownBlock.Table, style: TextStyle, color: Color, modifier: Modifier = Modifier) {
    val scroll = rememberScrollState()
    val shape = RoundedCornerShape(10.dp)
    val cellStyle = style.copy(fontSize = style.fontSize * 0.9f, lineHeight = style.lineHeight * 0.86f)
    Layout(
        contents = listOf(
            {
                for (row in table.rows.indices) {
                    if (row == 0) Box(Modifier.background(T3Colors.SurfaceElevated)) else Box { HorizontalDivider(color = T3Colors.Border) }
                }
            },
            {
                table.rows.forEachIndexed { row, cells ->
                    cells.forEachIndexed { column, cell ->
                        Text(
                            text = cell,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                            style = cellStyle,
                            color = color,
                            fontWeight = if (row == 0) FontWeight.SemiBold else null,
                            textAlign = table.alignments[column],
                        )
                    }
                }
            },
        ),
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(T3Colors.Surface)
            .border(1.dp, T3Colors.Border, shape)
            .drawWithContent {
                drawContent()
                if (scroll.canScrollForward) {
                    val start = size.width - 28.dp.toPx()
                    drawRect(
                        Brush.horizontalGradient(listOf(Color.Transparent, T3Colors.Background), startX = start, endX = size.width),
                        topLeft = Offset(start, 0f),
                    )
                }
            }
            // A table that fits leaves sideways swipes to the conversation.
            .horizontalScroll(scroll, enabled = scroll.maxValue in 1..<Int.MAX_VALUE),
    ) { (backgrounds, cells), constraints ->
        val columns = table.alignments.size
        fun widest(measure: (Int) -> Int) = List(columns) { column ->
            (column until cells.size step columns).maxOf(measure)
        }
        // Scrolling lifts the maximum width but keeps the minimum, which is the visible width.
        val widths = tableColumnWidths(
            longestWord = widest { cells[it].minIntrinsicWidth(Constraints.Infinity) },
            singleLine = widest { cells[it].maxIntrinsicWidth(Constraints.Infinity) },
            available = constraints.minWidth,
            readable = 80.dp.roundToPx()..140.dp.roundToPx(),
            widest = minOf(220.dp.roundToPx(), constraints.minWidth * 2 / 3),
        )
        val lefts = widths.runningFold(0, Int::plus)
        val rows = cells.mapIndexed { index, cell -> cell.measure(Constraints.fixedWidth(widths[index % columns])) }.chunked(columns)
        val heights = rows.map { row -> row.maxOf { it.height } }
        val behind = backgrounds.mapIndexed { row, box -> box.measure(Constraints.fixed(lefts.last(), heights[row])) }
        layout(lefts.last(), heights.sum()) {
            var top = 0
            rows.forEachIndexed { row, placeables ->
                behind[row].place(0, top)
                placeables.forEachIndexed { column, cell -> cell.place(lefts[column], top) }
                top += heights[row]
            }
        }
    }
}
