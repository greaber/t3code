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
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.t3.android.protocol.SuggestedMessage
import codes.t3.android.protocol.parseSuggestedMessage
import codes.t3.android.ui.theme.T3Colors

internal sealed interface MarkdownBlock {
    data class Prose(val text: String) : MarkdownBlock
    /** [closed] is false while the closing fence has not arrived. */
    data class Code(val language: String, val code: String, val closed: Boolean) : MarkdownBlock
}

private val FENCE = Regex("^[ \\t]*(`{3,}|~{3,})(.*)$")

internal fun parseMarkdownBlocks(raw: String): List<MarkdownBlock> {
    val blocks = mutableListOf<MarkdownBlock>()
    val proseBuf = StringBuilder()
    val codeBuf = StringBuilder()
    var fence: String? = null
    var codeLang = ""

    fun flushProse() {
        val text = proseBuf.toString().trimEnd()
        if (text.isNotEmpty()) blocks.add(MarkdownBlock.Prose(text))
        proseBuf.setLength(0)
    }

    fun flushCode(closed: Boolean) {
        blocks.add(MarkdownBlock.Code(codeLang, codeBuf.toString().trimEnd(), closed))
        codeBuf.setLength(0)
        fence = null
    }

    for (line in raw.lines()) {
        val (marks, info) = FENCE.find(line)?.destructured?.let { (marks, info) -> marks to info.trim() } ?: ("" to "")
        val open = fence
        when {
            // Only a fence at least as long closes a block, so one quoted inside it stays code.
            open != null && marks.startsWith(open) && info.isEmpty() -> flushCode(closed = true)
            open != null -> codeBuf.appendLine(line)
            marks.isNotEmpty() && !(marks[0] == '`' && '`' in info) -> {
                flushProse()
                fence = marks
                codeLang = info
            }
            else -> proseBuf.appendLine(line)
        }
    }
    if (fence != null) flushCode(closed = false) else flushProse()
    return blocks
}

private fun renderInlineMarkdown(text: String): AnnotatedString = buildAnnotatedString {
    val lines = text.lines()
    lines.forEachIndexed { lineIdx, rawLine ->
        val line = when {
            rawLine.startsWith("### ") -> {
                withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = T3Colors.Foreground)) {
                    append(rawLine.removePrefix("### "))
                }
                if (lineIdx < lines.lastIndex) append("\n")
                return@forEachIndexed
            }
            rawLine.startsWith("## ") -> {
                withStyle(SpanStyle(fontWeight = FontWeight.Bold, fontSize = 16.sp, color = T3Colors.Foreground)) {
                    append(rawLine.removePrefix("## "))
                }
                if (lineIdx < lines.lastIndex) append("\n")
                return@forEachIndexed
            }
            rawLine.startsWith("# ") -> {
                withStyle(SpanStyle(fontWeight = FontWeight.Bold, fontSize = 18.sp, color = T3Colors.Foreground)) {
                    append(rawLine.removePrefix("# "))
                }
                if (lineIdx < lines.lastIndex) append("\n")
                return@forEachIndexed
            }
            rawLine.startsWith("- ") || rawLine.startsWith("* ") -> "• " + rawLine.drop(2)
            else -> rawLine
        }

        var i = 0
        while (i < line.length) {
            when {
                line.startsWith("**", i) -> {
                    val end = line.indexOf("**", i + 2)
                    if (end != -1) {
                        withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = T3Colors.Foreground)) {
                            append(line.substring(i + 2, end))
                        }
                        i = end + 2
                    } else {
                        append("**")
                        i += 2
                    }
                }
                line[i] == '`' -> {
                    val end = line.indexOf('`', i + 1)
                    if (end != -1) {
                        withStyle(
                            SpanStyle(
                                fontFamily = FontFamily.Monospace,
                                fontSize = 13.sp,
                                background = T3Colors.SurfaceElevated,
                                color = T3Colors.Accent,
                            ),
                        ) {
                            append(" ${line.substring(i + 1, end)} ")
                        }
                        i = end + 1
                    } else {
                        append('`')
                        i++
                    }
                }
                line[i] == '*' && i + 1 < line.length && line[i + 1] != ' ' -> {
                    val end = line.indexOf('*', i + 1)
                    if (end != -1) {
                        withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                            append(line.substring(i + 1, end))
                        }
                        i = end + 1
                    } else {
                        append('*')
                        i++
                    }
                }
                else -> {
                    append(line[i])
                    i++
                }
            }
        }
        if (lineIdx < lines.lastIndex) append("\n")
    }
}

@Composable
internal fun MarkdownText(
    markdown: String,
    modifier: Modifier = Modifier,
    textColor: Color = T3Colors.Foreground,
    suggestedMessage: (@Composable (message: SuggestedMessage, closed: Boolean) -> Unit)? = null,
) {
    val context = LocalContext.current
    val blocks = remember(markdown) { parseMarkdownBlocks(markdown) }

    SelectionContainer(modifier = modifier) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for (block in blocks) {
                when (block) {
                    is MarkdownBlock.Prose -> {
                        val annotated = remember(block.text) { renderInlineMarkdown(block.text) }
                        Text(
                            text = annotated,
                            style = MaterialTheme.typography.bodyLarge,
                            color = textColor,
                        )
                    }
                    is MarkdownBlock.Code -> {
                        val message = remember(block, suggestedMessage != null) {
                            if (suggestedMessage == null) null else parseSuggestedMessage(block.language, block.code)
                        }
                        if (suggestedMessage != null && message != null) {
                            // Its text field and buttons take their own touches.
                            DisableSelection { suggestedMessage(message, block.closed) }
                            continue
                        }
                        Column(
                            modifier = Modifier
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
                }
            }
        }
    }
}

fun copyToClipboard(context: Context, label: String, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    cm.setPrimaryClip(ClipData.newPlainText(label, text))
    Toast.makeText(context, "Copied $label", Toast.LENGTH_SHORT).show()
}

fun formatRelativeTime(epochMs: Long): String {
    if (epochMs <= 0L) return ""
    val diffSec = ((System.currentTimeMillis() - epochMs) / 1000L).coerceAtLeast(0L)
    return when {
        diffSec < 60 -> "now"
        diffSec < 3600 -> "${diffSec / 60}m"
        diffSec < 86400 -> "${diffSec / 3600}h"
        diffSec < 604800 -> "${diffSec / 86400}d"
        else -> "${diffSec / 604800}w"
    }
}
