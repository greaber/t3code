package codes.t3.android.ui

import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.sp
import codes.t3.android.ui.components.MarkdownBlock
import codes.t3.android.ui.components.MarkdownLink
import codes.t3.android.ui.components.markdownLink
import codes.t3.android.ui.components.parseMarkdown
import codes.t3.android.ui.components.tableColumnWidths
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownTest {
    private fun parse(markdown: String) =
        parseMarkdown(markdown, TextStyle(fontSize = 15.sp, lineHeight = 22.sp)) { it.length * 10f }

    private fun prose(markdown: String) = (parse(markdown).single() as MarkdownBlock.Prose).text

    @Test
    fun tablesKeepTheirColumnsAndFormatting() {
        val (before, table, after) = parse(
            """
            Results:

            | Check | SHA | Time |
            |:--|:-:|--:|
            | `a \| b` | [docs](https://t3.codes) |
            | one<br>two | x | 5 s | dropped |

            Done
            """.trimIndent(),
        )
        assertEquals("Results:", (before as MarkdownBlock.Prose).text.text)
        assertEquals("Done", (after as MarkdownBlock.Prose).text.text)
        table as MarkdownBlock.Table
        assertEquals(
            listOf(listOf("Check", "SHA", "Time"), listOf("a | b", "docs", ""), listOf("one\ntwo", "x", "5 s")),
            table.rows.map { row -> row.map { it.text } },
        )
        assertEquals(listOf(TextAlign.Start, TextAlign.Center, TextAlign.End), table.alignments)
        assertEquals(1, table.rows[1][1].getLinkAnnotations(0, 4).size)
    }

    @Test
    fun brokenTablesStayRectangular() {
        assertEquals(emptyList<MarkdownBlock>(), parse("|\n|---|"))
        for (source in listOf("| |\n|---|\n| a |", "| a |\n|---|---|\n| b | c |", "|\n|---|\n| a |")) {
            for (table in parse(source).filterIsInstance<MarkdownBlock.Table>()) {
                assertTrue(source, table.rows.all { it.size == table.alignments.size })
            }
        }
    }

    @Test
    fun columnsShrinkToFitAndScrollOnlyWhenTheyWouldBeUnreadable() {
        fun widths(words: List<Int>, lines: List<Int>) = tableColumnWidths(words, lines, available = 400, readable = 80..140, widest = 220)
        // Room to spare goes to every column, and the last one ends at the edge.
        assertEquals(listOf(100, 300), widths(listOf(40, 60), listOf(50, 150)))
        val wrapped = widths(listOf(60, 300, 60), listOf(70, 400, 500))
        assertEquals(400, wrapped.sum())
        assertEquals(70, wrapped[0])
        assertTrue(wrapped.toString(), wrapped[1] >= 140 && wrapped[2] >= 80)
        assertEquals(listOf(220, 90, 90, 90, 90), widths(listOf(90, 90, 90, 90, 90), listOf(600, 90, 90, 90, 90)))
    }

    @Test
    fun listsIndentAndCopyAsSeparateLines() {
        val text = prose("Intro\n\n9. First\n10. Second\n    - Nested **`code`**\n\n## Next")
        assertEquals("Intro\n9.  First\n10.  Second\n•  Nested code\nNext", text.text)
        val indents = text.paragraphStyles.mapNotNull { it.item.textIndent }.map { it.firstLine.value to it.restLine.value }
        assertEquals(listOf(0f to 0f, 0f to 40f, 0f to 50f, 50f to 80f, 0f to 0f), indents)
        assertEquals("☑  Done\n2.  Next", prose("1. [x] Done\n2. Next").text)
        val code = parse("1. Run\n\n   ```sh\n   ls\n   ```").last()
        assertEquals(MarkdownBlock.Code("sh", "ls", 40f), code)
    }

    @Test
    fun plainTextStaysAsWritten() {
        assertEquals("Line one\nsnake_case_name, ~20 ms, ~30 ms, *.kt", prose("Line one\nsnake_case_name, ~20 ms, ~30 ms, *.kt").text)
        assertEquals("Use <name> here", prose("Use <name> here").text)
        assertEquals("Keep this", prose("<!-- TODO --> Keep this").text)
        val anchor = prose("See [below](#details)")
        assertEquals("See below", anchor.text)
        assertTrue(anchor.getLinkAnnotations(0, anchor.length).isEmpty())
        val bare = prose("At https://t3.codes/a.")
        assertEquals("https://t3.codes/a", (bare.getLinkAnnotations(0, bare.length).single().item as LinkAnnotation.Url).url)
    }

    @Test
    fun aLinkedImageOpensTheLink() {
        val badge = prose("[![CI](https://img.example/ci.svg)](https://ci.example/run) ![](https://img.example/shots/)")
        assertEquals("CI shots", badge.text)
        assertEquals(
            listOf("https://ci.example/run", "https://img.example/shots/"),
            badge.getLinkAnnotations(0, badge.length).map { (it.item as LinkAnnotation.Url).url },
        )
    }

    @Test
    fun deepNestingIsLimited() {
        fun depth(blocks: List<MarkdownBlock>): Int =
            blocks.maxOfOrNull { if (it is MarkdownBlock.Quote) 1 + depth(it.blocks) else 0 } ?: 0
        assertEquals(2, depth(parse(">> Twice")))
        assertTrue(depth(parse(">".repeat(5_000) + " Deep")) <= 16)
        assertTrue("Deep" in prose("*a ".repeat(5_000) + "Deep" + " b*".repeat(5_000)).text)
    }

    @Test
    fun linksNameWebPagesFilesAndThreads() {
        assertEquals(MarkdownLink.Web("https://t3.codes/a:1"), markdownLink("https://t3.codes/a:1"))
        assertEquals(MarkdownLink.Web("https://t3.codes/a%20b"), markdownLink("https://t3.codes/a b"))
        assertEquals(MarkdownLink.File("/d/repo/a b+c.kt", 42), markdownLink("/d/repo/a%20b+c.kt:42"))
        assertEquals(MarkdownLink.File("/d/repo/a.kt", 42), markdownLink("/d/repo/a.kt:42-50"))
        assertEquals(MarkdownLink.File("/d/repo/a.kt", 42), markdownLink("/d/repo/a.kt:42:7"))
        assertEquals(MarkdownLink.File("src/a.kt", 7), markdownLink("src/a.kt#L7-L9"))
        assertEquals(MarkdownLink.File("README.md", 3), markdownLink("README.md:3"))
        assertEquals(MarkdownLink.File("/tmp/a.md", null), markdownLink("file:///tmp/a.md"))
        assertEquals(MarkdownLink.File("/tmp/a.md", 4), markdownLink("file://localhost/tmp/a.md#l4"))
        // The ID holds its own percent escapes, which stay as written.
        assertEquals(MarkdownLink.Thread("env", "thread:mcp%3A9:1"), markdownLink("t3-thread://v2/env/thread:mcp%3A9:1"))
        assertEquals(MarkdownLink.Thread(null, "t1"), markdownLink("t3-thread://v1/t1"))
        assertEquals(MarkdownLink.Thread("env", "a b"), markdownLink("https://app.t3.codes/threads/env/a%20b"))
        val prompt = "https://app.t3.codes/threads/env/a?prompt=Hi"
        assertEquals(MarkdownLink.Web(prompt), markdownLink(prompt))
        for (href in listOf("#top", "//host/share", "file://host/share/a", "file:///%2Fhost/a", "https:// ", "javascript:alert(1)", "intent://x", "t3-thread://v2/env", "")) {
            assertNull(href, markdownLink(href))
        }
    }
}
