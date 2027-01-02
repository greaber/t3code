package codes.t3.android.ui.components

import androidx.compose.runtime.Immutable
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.ParagraphStyle
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextIndent
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import codes.t3.android.ui.theme.T3Colors
import org.commonmark.ext.autolink.AutolinkExtension
import org.commonmark.ext.autolink.AutolinkType
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TableRow
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.ext.task.list.items.TaskListItemMarker
import org.commonmark.ext.task.list.items.TaskListItemsExtension
import org.commonmark.node.BlockQuote
import org.commonmark.node.Code
import org.commonmark.node.Emphasis
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Heading
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.ListBlock
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.Text
import org.commonmark.node.ThematicBreak
import org.commonmark.parser.Parser

internal sealed interface MarkdownBlock {
    /** How far list nesting moves the block to the right, in sp. */
    val indent: Float

    /**
     * Paragraphs, headings and lists in a row. One text keeps line breaks when the user copies a selection.
     * Its text sets its own font size. Show it with a tiny base size, which is the height of the empty line
     * that ends each gap.
     */
    data class Prose(val text: AnnotatedString, val startsWithHeading: Boolean) : MarkdownBlock {
        override val indent get() = 0f
    }
    data class Code(val language: String, val code: String, override val indent: Float) : MarkdownBlock
    @Immutable
    data class Table(
        val rows: List<List<AnnotatedString>>,
        val alignments: List<TextAlign>,
        override val indent: Float,
    ) : MarkdownBlock
    @Immutable
    data class Quote(val blocks: List<MarkdownBlock>, override val indent: Float) : MarkdownBlock
    data class Rule(override val indent: Float) : MarkdownBlock
}

private val parser = Parser.builder()
    .extensions(
        listOf(
            TablesExtension.create(),
            TaskListItemsExtension.create(),
            // A single tilde usually means "about", as in ~20 ms.
            StrikethroughExtension.builder().requireTwoTildes(true).build(),
            AutolinkExtension.builder().linkTypes(AutolinkType.URL).build(),
        ),
    )
    // Rendering recurses into quotes and emphasis, so a long line of ">" or "*" would overflow the stack.
    .maxOpenBlockParsers(16)
    .maxInlineNesting(32)
    .build()

private val linkStyles = TextLinkStyles(SpanStyle(color = T3Colors.Info))
private val lineBreakTag = Regex("<br\\s*/?>", RegexOption.IGNORE_CASE)
private val htmlComment = Regex("<!--.*?-->", RegexOption.DOT_MATCHES_ALL)

/** [markerWidth] measures a list marker in sp, so wrapped lines start below the item's text. */
internal fun parseMarkdown(markdown: String, style: TextStyle, markerWidth: (String) -> Float): List<MarkdownBlock> =
    MarkdownBuilder(style, markerWidth).build(parser.parse(markdown))

private val Node.children get() = generateSequence(firstChild) { it.next }

private class MarkdownBuilder(private val style: TextStyle, private val markerWidth: (String) -> Float) {
    private val blocks = mutableListOf<MarkdownBlock>()
    private var prose = AnnotatedString.Builder()
    private var startsWithHeading = false

    fun build(parent: Node): List<MarkdownBlock> {
        for (child in parent.children) add(child, indent = 0f, gap = PARAGRAPH_GAP)
        endProse()
        return blocks
    }

    private fun add(node: Node, indent: Float, gap: Float, marker: String = "") {
        fun block(block: MarkdownBlock) {
            if (marker.isNotEmpty()) paragraph(indent, gap, marker) {}
            endProse()
            blocks += block
        }
        when (node) {
            is Paragraph -> paragraph(indent, gap, marker) { inlines(node) }
            is Heading -> heading(node, indent, marker)
            is ListBlock -> {
                if (marker.isNotEmpty()) paragraph(indent, gap, marker) {}
                list(node, indent, gap)
            }
            is FencedCodeBlock -> block(MarkdownBlock.Code(node.info.orEmpty().substringBefore(' '), node.literal.trimEnd(), indent))
            is IndentedCodeBlock -> block(MarkdownBlock.Code("", node.literal.trimEnd(), indent))
            is BlockQuote -> block(MarkdownBlock.Quote(MarkdownBuilder(style, markerWidth).build(node), indent))
            is TableBlock -> table(node, indent)?.let(::block)
            is ThematicBreak -> block(MarkdownBlock.Rule(indent))
            is HtmlBlock -> node.literal.replace(htmlComment, "").trim().let { html ->
                if (html.isNotEmpty()) paragraph(indent, gap, marker) { append(html) }
            }
        }
    }

    private fun list(list: ListBlock, indent: Float, gap: Float) {
        val itemGap = if (list.isTight) TIGHT_GAP else PARAGRAPH_GAP
        val start = (list as? OrderedList)?.markerStartNumber ?: 1
        list.children.forEachIndexed { index, item ->
            val task = item.firstChild as? TaskListItemMarker
            val marker = when {
                task != null -> if (task.isChecked) "☑  " else "☐  "
                list is OrderedList -> "${start + index}.  "
                else -> "•  "
            }
            val contents = item.children.filter { it !is TaskListItemMarker }.toList()
            val contentIndent = indent + markerWidth(marker)
            val firstGap = if (index == 0) gap else itemGap
            if (contents.isEmpty()) paragraph(contentIndent, firstGap, marker) {}
            contents.forEachIndexed { part, node ->
                add(node, contentIndent, if (part == 0) firstGap else itemGap, if (part == 0) marker else "")
            }
        }
    }

    private fun paragraph(
        indent: Float,
        gap: Float,
        marker: String = "",
        scale: Float = 1f,
        content: AnnotatedString.Builder.() -> Unit,
    ) {
        if (prose.length > 0) {
            // The empty line separates paragraphs on screen and in copied text.
            prose.withStyle(ParagraphStyle(lineHeight = gap.sp)) { append("\n") }
        }
        val firstLine = if (marker.isEmpty()) indent else indent - markerWidth(marker)
        prose.withStyle(ParagraphStyle(lineHeight = style.lineHeight * scale, textIndent = TextIndent(firstLine.sp, indent.sp))) {
            withStyle(SpanStyle(fontSize = style.fontSize * scale)) {
                if (marker.isNotEmpty()) withStyle(SpanStyle(color = T3Colors.Muted)) { append(marker) }
                content()
            }
        }
    }

    private fun heading(node: Heading, indent: Float, marker: String) {
        val scale = when (node.level) { 1 -> 1.3f; 2 -> 1.15f; else -> 1f }
        val weight = if (node.level <= 2) FontWeight.Bold else FontWeight.SemiBold
        if (prose.length == 0) startsWithHeading = true
        paragraph(indent, HEADING_GAP, marker, scale) { withStyle(SpanStyle(fontWeight = weight)) { inlines(node) } }
    }

    private fun table(node: TableBlock, indent: Float): MarkdownBlock.Table? {
        val rows = node.children.flatMap { it.children }.filterIsInstance<TableRow>().map { row ->
            row.children.filterIsInstance<TableCell>().toList()
        }.toList()
        // The parser accepts a lone "|" as a header without cells, and headers shorter than their rows.
        val columns = rows.maxOf { it.size }
        if (columns == 0) return null
        return MarkdownBlock.Table(
            rows = rows.map { row ->
                List(columns) { column ->
                    AnnotatedString.Builder().apply { row.getOrNull(column)?.let { inlines(it) } }.toAnnotatedString()
                }
            },
            alignments = List(columns) { column ->
                when (rows.firstNotNullOfOrNull { it.getOrNull(column) }?.alignment) {
                    TableCell.Alignment.CENTER -> TextAlign.Center
                    TableCell.Alignment.RIGHT -> TextAlign.End
                    else -> TextAlign.Start
                }
            },
            indent = indent,
        )
    }

    private fun endProse() {
        if (prose.length > 0) blocks += MarkdownBlock.Prose(prose.toAnnotatedString(), startsWithHeading)
        prose = AnnotatedString.Builder()
        startsWithHeading = false
    }

    private fun AnnotatedString.Builder.inlines(parent: Node, linked: Boolean = false) {
        for (node in parent.children) when (node) {
            is Text -> append(node.literal)
            // Agents break a line where they want one, so it stays visible.
            is SoftLineBreak, is HardLineBreak -> append("\n")
            is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { inlines(node, linked) }
            is StrongEmphasis -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { inlines(node, linked) }
            is Strikethrough -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { inlines(node, linked) }
            is Code -> withStyle(
                SpanStyle(
                    fontFamily = FontFamily.Monospace,
                    fontSize = CODE_SCALE,
                    background = T3Colors.SurfaceElevated,
                    color = if (linked) T3Colors.Info else T3Colors.Accent,
                ),
            ) { append(node.literal) }
            is Link -> link(node.destination) { inlines(node, linked = true) }
            is Image -> {
                val label: AnnotatedString.Builder.() -> Unit = {
                    if (node.firstChild != null) inlines(node, linked = true)
                    else append(node.destination.trimEnd('/').substringAfterLast('/'))
                }
                if (linked) label() else link(node.destination, label)
            }
            is HtmlInline -> append(if (lineBreakTag.matches(node.literal)) "\n" else node.literal.replace(htmlComment, ""))
        }
    }

    private fun AnnotatedString.Builder.link(href: String, label: AnnotatedString.Builder.() -> Unit) {
        if (markdownLink(href) == null) label() else withLink(LinkAnnotation.Url(href, linkStyles)) { label() }
    }

    private companion object {
        const val PARAGRAPH_GAP = 10f
        const val HEADING_GAP = 16f
        const val TIGHT_GAP = 5f
        val CODE_SCALE = 0.88.em
    }
}
