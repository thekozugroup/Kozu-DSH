package com.kozu.dshremote

import org.junit.Assert.assertEquals
import org.junit.Test

class MarkdownTest {
    private fun words(spans: List<Span>) = spans.joinToString("") { it.text }

    @Test
    fun blocksAreFound() {
        val blocks = markdown(
            "## Plan\n\nRead *this*\nfirst.\n\n1. One\n2. **Two**\n   goes on\n   - deeper\n\n```ts\nconst a = 1\n\n# no heading\n```\n\n| A | B |\n|---|:-:|\n| `x|` \\| y | 2 |\n\n> said\n> twice\n\n---\n- [x] done\n- [ ] open",
        )
        assertEquals(Block.Text(listOf(Span("Plan")), 2), blocks[0])
        assertEquals(listOf(Span("Read "), Span("this", italic = true), Span("\nfirst.")), (blocks[1] as Block.Text).spans)
        assertEquals(listOf("1." to 0, "2." to 0, "•" to 1), (blocks[2] as Block.Listed).rows.map { it.mark to it.depth })
        assertEquals("Two\ngoes on", words((blocks[2] as Block.Listed).rows[1].spans))
        assertEquals(Block.Code("const a = 1\n\n# no heading"), blocks[3])
        assertEquals(2, (blocks[4] as Block.Table).rows.size)
        assertEquals("said\ntwice", words(((blocks[5] as Block.Quote).blocks[0] as Block.Text).spans))
        assertEquals(Block.Line, blocks[6])
        assertEquals(listOf("☑", "☐"), (blocks[7] as Block.Listed).rows.map { it.mark })
        assertEquals(8, blocks.size)
    }

    @Test
    fun spansAreFound() {
        assertEquals(listOf(Span("a_b_c and "), Span("x * y", code = true), Span(" 2 * 3 * 4")), spans("a_b_c and `x * y` 2 * 3 * 4"))
        assertEquals(listOf(Span("see "), Span("the ", bold = true, link = "https://a.b/c_(d)"), Span("docs", bold = true, code = true, link = "https://a.b/c_(d)")), spans("see **[the `docs`](https://a.b/c_(d))**"))
        assertEquals(listOf(Span("https://a.b/c", link = "https://a.b/c"), Span(".")), spans("https://a.b/c."))
        assertEquals(listOf(Span("*not*")), spans("\\*not\\*"))
    }

    @Test
    fun whatIsStillBeingWrittenIsShown() {
        assertEquals(listOf(Block.Code("let a")), markdown("```js\nlet a"))
        assertEquals(listOf(Block.Text(listOf(Span("**bo")))), markdown("**bo"))
        assertEquals(emptyList<Block>(), markdown(""))
    }
}
