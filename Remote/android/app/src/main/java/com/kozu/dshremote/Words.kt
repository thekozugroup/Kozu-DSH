package com.kozu.dshremote

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em

/** What a model wrote, drawn. */
@Composable
fun Words(text: String, modifier: Modifier = Modifier) {
    val blocks = remember(text) { markdown(text) }
    SelectionContainer(modifier) { Blocks(blocks) }
}

@Composable
private fun Blocks(blocks: List<Block>) {
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        for (block in blocks) when (block) {
            is Block.Text -> when (block.heading) {
                0 -> Text(styled(block.spans), style = type.bodyLarge)
                1 -> Text(styled(block.spans), Modifier.semantics { heading() }, style = type.headlineSmall, fontWeight = FontWeight.SemiBold)
                2 -> Text(styled(block.spans), Modifier.semantics { heading() }, style = type.titleLarge)
                else -> Text(styled(block.spans), Modifier.semantics { heading() }, style = type.titleMedium, fontWeight = FontWeight.SemiBold)
            }
            is Block.Code -> Code(block.text)
            is Block.Listed -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                for (row in block.rows) Row(Modifier.padding(start = (row.depth.coerceAtMost(5) * 16).dp)) {
                    Text(row.mark, Modifier.widthIn(min = 22.dp).padding(end = 6.dp), colors.onSurfaceVariant, style = type.bodyLarge)
                    Text(styled(row.spans), Modifier.weight(1f), style = type.bodyLarge)
                }
            }
            is Block.Quote -> Row(Modifier.height(IntrinsicSize.Min)) {
                Box(Modifier.width(3.dp).fillMaxHeight().background(colors.outlineVariant, RoundedCornerShape(2.dp)))
                Box(Modifier.padding(start = 12.dp)) { Blocks(block.blocks) }
            }
            is Block.Table -> Row(Modifier.horizontalScroll(rememberScrollState()).background(colors.surfaceContainerLow, RoundedCornerShape(14.dp)).padding(horizontal = 6.dp, vertical = 4.dp)) {
                for (column in 0 until block.rows.maxOf { it.size }) Column {
                    block.rows.forEachIndexed { index, row ->
                        Text(styled(row.getOrNull(column).orEmpty()), Modifier.padding(horizontal = 10.dp, vertical = 7.dp), style = type.bodyMedium, softWrap = false, maxLines = 1, fontWeight = if (index == 0) FontWeight.SemiBold else null)
                    }
                }
            }
            Block.Line -> HorizontalDivider(color = colors.outlineVariant)
        }
    }
}

@Composable
fun Code(text: String, modifier: Modifier = Modifier, hasCopy: Boolean = true) {
    val colors = MaterialTheme.colorScheme
    val clipboard = LocalClipboardManager.current
    Box(modifier.fillMaxWidth().background(colors.surfaceContainerLow, RoundedCornerShape(14.dp))) {
        Text(text, Modifier.horizontalScroll(rememberScrollState()).padding(start = 14.dp, top = 12.dp, bottom = 12.dp, end = if (hasCopy) 48.dp else 14.dp), style = Mono, softWrap = false)
        if (hasCopy) RoundButton(Icons.Copy, "Copy code", { clipboard.setText(AnnotatedString(text)) }, Modifier.align(Alignment.TopEnd), colors.surfaceContainerLow, colors.onSurfaceVariant, size = 36)
    }
}

@Composable
private fun styled(spans: List<Span>): AnnotatedString {
    val colors = MaterialTheme.colorScheme
    return remember(spans, colors) {
        buildAnnotatedString {
            for (span in spans) {
                val style = SpanStyle(
                    fontWeight = if (span.bold) FontWeight.SemiBold else null,
                    fontStyle = if (span.italic) FontStyle.Italic else null,
                    fontFamily = if (span.code) FontFamily.Monospace else null,
                    fontSize = if (span.code) 0.9.em else androidx.compose.ui.unit.TextUnit.Unspecified,
                    background = if (span.code) colors.surfaceContainer else Color.Unspecified,
                    textDecoration = if (span.struck) TextDecoration.LineThrough else null,
                )
                // Others are paths on the Mac, which this phone cannot open.
                if (span.link != null && Regex("(https?://|mailto:).+").matches(span.link)) {
                    withLink(LinkAnnotation.Url(span.link, TextLinkStyles(style.copy(color = colors.primary, textDecoration = TextDecoration.Underline)))) { append(span.text) }
                } else withStyle(style) { append(span.text) }
            }
        }
    }
}
