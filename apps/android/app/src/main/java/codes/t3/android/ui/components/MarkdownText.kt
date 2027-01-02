package codes.t3.android.ui.components

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.t3.android.ui.theme.T3Colors

@Composable
fun MarkdownText(
    markdown: String,
    modifier: Modifier = Modifier,
    textColor: Color = T3Colors.Foreground,
    style: TextStyle = MaterialTheme.typography.bodyLarge,
) {
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val blocks = remember(markdown, style, measurer, density) {
        parseMarkdown(markdown, style) { marker ->
            with(density) { measurer.measure(marker, style).size.width.toSp().value }
        }
    }
    SelectionContainer(modifier = modifier) { MarkdownBlocks(blocks, style, textColor) }
}

@Composable
private fun MarkdownBlocks(blocks: List<MarkdownBlock>, style: TextStyle, color: Color, modifier: Modifier = Modifier) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(10.dp)) {
        blocks.forEachIndexed { index, block ->
            val indented = with(LocalDensity.current) { Modifier.padding(start = block.indent.sp.toDp()) }
            when (block) {
                is MarkdownBlock.Prose -> Text(
                    text = block.text,
                    modifier = if (index > 0 && block.startsWithHeading) Modifier.padding(top = 6.dp) else Modifier,
                    style = style.copy(fontSize = 1.sp),
                    color = color,
                )
                is MarkdownBlock.Code -> CodeCard(block, indented)
                is MarkdownBlock.Table -> MarkdownTable(block, style, color, indented)
                is MarkdownBlock.Quote -> MarkdownBlocks(
                    blocks = block.blocks,
                    style = style,
                    color = T3Colors.Muted,
                    modifier = indented
                        .drawBehind { drawRect(T3Colors.Border, size = size.copy(width = 3.dp.toPx())) }
                        .padding(start = 12.dp),
                )
                is MarkdownBlock.Rule -> HorizontalDivider(indented.padding(vertical = 4.dp), color = T3Colors.Border)
            }
        }
    }
}

@Composable
private fun CodeCard(block: MarkdownBlock.Code, modifier: Modifier) {
    val context = LocalContext.current
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(T3Colors.CodeBackground)
            .border(1.dp, T3Colors.Border, RoundedCornerShape(10.dp)),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(T3Colors.Surface)
                .padding(horizontal = 10.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = block.language.ifEmpty { "code" },
                style = MaterialTheme.typography.labelSmall,
                color = T3Colors.Muted,
                fontFamily = FontFamily.Monospace,
            )
            IconButton(
                onClick = { copyToClipboard(context, "Code", block.code) },
                modifier = Modifier.size(28.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.ContentCopy,
                    contentDescription = "Copy code",
                    tint = T3Colors.Muted,
                    modifier = Modifier.size(15.dp),
                )
            }
        }
        Text(
            text = block.code,
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(10.dp),
            fontFamily = FontFamily.Monospace,
            fontSize = 12.5.sp,
            lineHeight = 18.sp,
            color = T3Colors.Foreground,
        )
    }
}

fun copyToClipboard(context: Context, label: String, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    cm.setPrimaryClip(ClipData.newPlainText(label, text))
    Toast.makeText(context, "Copied $label", Toast.LENGTH_SHORT).show()
}

fun formatRelativeTime(epochMs: Long, now: Long = System.currentTimeMillis()): String {
    if (epochMs <= 0L) return ""
    val diffSec = ((now - epochMs) / 1000L).coerceAtLeast(0L)
    return when {
        diffSec < 60 -> "now"
        diffSec < 3600 -> "${diffSec / 60}m"
        diffSec < 86400 -> "${diffSec / 3600}h"
        diffSec < 604800 -> "${diffSec / 86400}d"
        else -> "${diffSec / 604800}w"
    }
}
