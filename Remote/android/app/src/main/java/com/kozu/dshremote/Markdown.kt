package com.kozu.dshremote

/** The parts of Markdown that models use, as blocks to draw. */
sealed interface Block {
    data class Text(val spans: List<Span>, val heading: Int = 0) : Block
    data class Code(val text: String) : Block
    data class Listed(val rows: List<Row>) : Block
    data class Quote(val blocks: List<Block>) : Block
    data class Table(val rows: List<List<List<Span>>>) : Block
    data object Line : Block

    /** `mark` is what stands in front of it: a bullet, a number or a box. */
    data class Row(val depth: Int, val mark: String, val spans: List<Span>)
}

data class Span(val text: String, val bold: Boolean = false, val italic: Boolean = false, val code: Boolean = false, val struck: Boolean = false, val link: String? = null)

private val FENCE = Regex("^\\s*(```+|~~~+).*$")
private val HEADING = Regex("^(#{1,6})\\s+(.*?)\\s*#*\\s*$")
private val RULE = Regex("^\\s*([-*_])(\\s*\\1){2,}\\s*$")
private val ROW = Regex("^(\\s*)([-*+]|\\d{1,9}[.)])\\s+(.*)$")
private val BOX = Regex("^\\[([ xX])]\\s+(.*)$")
private val DIVIDER = Regex("^\\s*\\|?\\s*:?-+:?\\s*(\\|\\s*:?-+:?\\s*)*\\|?\\s*$")

fun markdown(text: String): List<Block> = blocks(text.replace("\r\n", "\n").split('\n'))

private fun blocks(lines: List<String>): List<Block> {
    val blocks = mutableListOf<Block>()
    val paragraph = mutableListOf<String>()
    fun finish() {
        if (paragraph.isNotEmpty()) blocks += Block.Text(spans(paragraph.joinToString("\n") { it.trim() }))
        paragraph.clear()
    }
    var at = 0
    while (at < lines.size) {
        val line = lines[at]
        val fence = FENCE.matchEntire(line)?.groupValues?.get(1)
        val heading = HEADING.matchEntire(line)
        when {
            fence != null -> {
                finish()
                val indent = line.indexOf(fence[0])
                val end = (at + 1 until lines.size).firstOrNull { lines[it].trim().let { said -> said.startsWith(fence) && said.all { char -> char == fence[0] } } } ?: lines.size
                blocks += Block.Code(lines.subList(at + 1, end).joinToString("\n") { it.drop(it.take(indent).takeWhile(Char::isWhitespace).length) })
                at = end
            }
            line.isBlank() -> finish()
            heading != null -> {
                finish()
                blocks += Block.Text(spans(heading.groupValues[2]), heading.groupValues[1].length)
            }
            RULE.matches(line) -> {
                finish()
                blocks += Block.Line
            }
            line.trimStart().startsWith(">") -> {
                finish()
                val end = (at until lines.size).firstOrNull { !lines[it].trimStart().startsWith(">") } ?: lines.size
                blocks += Block.Quote(blocks(lines.subList(at, end).map { it.trimStart().drop(1).removePrefix(" ") }))
                at = end - 1
            }
            ROW.matches(line) -> {
                finish()
                val rows = mutableListOf<Block.Row>()
                val said = mutableListOf<String>()
                var mark = ""
                var depth = 0
                fun row() {
                    if (said.isNotEmpty()) rows += Block.Row(depth, mark, spans(said.joinToString("\n")))
                    said.clear()
                }
                while (at < lines.size) {
                    val next = ROW.matchEntire(lines[at])
                    if (next != null && !RULE.matches(lines[at])) {
                        row()
                        val (indent, sign, rest) = next.destructured
                        val box = BOX.matchEntire(rest)
                        depth = indent.replace("\t", "    ").length / 2
                        mark = if (box != null) (if (box.groupValues[1] == " ") "☐" else "☑") else if (sign[0].isDigit()) sign else "•"
                        said += box?.groupValues?.get(2) ?: rest
                    } else if (lines[at].isBlank()) {
                        // A list goes on after a gap if another of its rows follows.
                        if (at + 1 >= lines.size || !ROW.matches(lines[at + 1])) break
                    } else if (lines[at][0].isWhitespace() && FENCE.matchEntire(lines[at]) == null) said += lines[at].trim()
                    else break
                    at++
                }
                row()
                blocks += Block.Listed(rows)
                at--
            }
            line.contains('|') && at + 1 < lines.size && lines[at + 1].contains('-') && DIVIDER.matches(lines[at + 1]) -> {
                finish()
                val end = (at + 2 until lines.size).firstOrNull { !lines[it].contains('|') } ?: lines.size
                blocks += Block.Table((listOf(line) + lines.subList(at + 2, end)).map { cells(it).map(::spans) })
                at = end - 1
            }
            else -> paragraph += line
        }
        at++
    }
    finish()
    return blocks
}

private fun cells(line: String) = line.trim().removePrefix("|").removeSuffix("|").split(Regex("(?<!\\\\)\\|")).map { it.trim().replace("\\|", "|") }

private val INLINE = Regex(
    "(?<!\\\\)(?:(?<code>`+)(?<inCode>.+?)(?<!`)\\k<code>(?!`)" +
        "|\\[(?<label>[^\\]\\n]+)]\\((?<target>[^()\\s]*(?:\\([^()\\s]*\\)[^()\\s]*)*)(?:\\s+\"[^\"]*\")?\\)" +
        "|(?<bare>https?://[^\\s<>\"'`)\\]]*[^\\s<>\"'`)\\].,;:!?*_])" +
        "|\\*\\*(?<bold>\\S(?:.*?\\S)?)\\*\\*|(?<!\\w)__(?<under>\\S(?:.*?\\S)?)__(?!\\w)" +
        "|~~(?<struck>\\S(?:.*?\\S)?)~~" +
        "|\\*(?<italic>[^\\s*](?:[^*]*?[^\\s*])?)\\*|(?<!\\w)_(?<low>[^\\s_](?:[^_]*?[^\\s_])?)_(?!\\w))",
    RegexOption.DOT_MATCHES_ALL,
)

internal fun spans(text: String, style: Span = Span("")): List<Span> {
    val spans = mutableListOf<Span>()
    var at = 0
    for (found in INLINE.findAll(text)) {
        if (found.range.first > at) spans += style.copy(text = plain(text.substring(at, found.range.first)))
        at = found.range.last + 1
        fun of(name: String) = found.groups[name]?.value
        val label = of("label")
        val bare = of("bare")
        val bold = of("bold") ?: of("under")
        val struck = of("struck")
        when {
            of("inCode") != null -> spans += style.copy(text = of("inCode")!!.let { if (it.isBlank()) it else it.trim() }, code = true)
            label != null -> spans += spans(label, style.copy(link = of("target")))
            bare != null -> spans += style.copy(text = bare, link = bare)
            bold != null -> spans += spans(bold, style.copy(bold = true))
            struck != null -> spans += spans(struck, style.copy(struck = true))
            else -> spans += spans((of("italic") ?: of("low"))!!, style.copy(italic = true))
        }
    }
    if (at < text.length) spans += style.copy(text = plain(text.substring(at)))
    return spans
}

private val ESCAPED = Regex("\\\\([\\\\`*_{}\\[\\]()#+.!|~>-])")

private fun plain(text: String) = ESCAPED.replace(text, "$1")
