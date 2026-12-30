package com.kozu.dshremote

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActionScope
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

/** Something an agent waits for. `open` is given where its thread is not on the screen. */
@Composable
fun AskCard(desk: Desk, ask: Ask, modifier: Modifier = Modifier, open: (() -> Unit)? = null) {
    val colors = MaterialTheme.colorScheme
    Surface(modifier.widthIn(max = 720.dp).fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp), RoundedCornerShape(28.dp), colors.raised, shadowElevation = 4.dp) {
        Column(Modifier.padding(16.dp), Arrangement.spacedBy(12.dp)) {
            if (open != null) Row(Modifier.fillMaxWidth().heightIn(min = 32.dp).clickable(onClickLabel = "Open the thread", role = Role.Button, onClick = open), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                Icon(Icons.device(desk.deviceOf(ask.thread)?.icon), null, Modifier.size(18.dp), colors.onSurfaceVariant)
                Text(desk.thread(ask.thread)?.title ?: "Untitled thread", Modifier.weight(1f), colors.onSurfaceVariant, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Icon(Icons.Right, null, Modifier.size(18.dp), colors.onSurfaceVariant)
            }
            when (ask) {
                is Ask.Approval -> Approval(desk, ask, if (open == null) Modifier.weight(1f, fill = false) else Modifier)
                is Ask.Questions -> Questions(desk, ask, if (open == null) Modifier.weight(1f, fill = false) else Modifier)
            }
        }
    }
}

@Composable
private fun Approval(desk: Desk, ask: Ask.Approval, middle: Modifier) {
    val tool by produceState<Result<Tool?>?>(null, ask) {
        val loaded = runCatching { desk.tool(ask) }
        // The second tap of a double tap must not allow the next one unseen.
        delay(500)
        value = loaded
    }
    Text("Allow ${ask.tool}?", style = MaterialTheme.typography.titleMedium)
    if (ask.reason.isNotBlank()) Text(ask.reason, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
    val told = tool
    when {
        told == null -> Text("Loading what it does…", color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
        told.getOrNull() == null -> Text("What it does could not be loaded. Look at the thread before you allow it.", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
        else -> Box(middle.heightIn(max = 200.dp).verticalScroll(rememberScrollState())) { Code(told.getOrNull()!!.input, hasCopy = false) }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        WideButton("Reject", { desk.approve(ask, false) }, Modifier.weight(1f), isMain = false)
        WideButton("Allow once", { desk.approve(ask, true) }, Modifier.weight(1f), isEnabled = told != null)
    }
}

@Composable
private fun Questions(desk: Desk, ask: Ask.Questions, middle: Modifier) {
    Column(middle.heightIn(max = 460.dp).verticalScroll(rememberScrollState()), Arrangement.spacedBy(20.dp)) {
        for (question in ask.questions) Asked(question)
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        WideButton("Skip", { desk.decline(ask) }, Modifier.weight(1f), isMain = false)
        WideButton("Answer", { desk.answer(ask) }, Modifier.weight(1f), isEnabled = ask.questions.all { it.isAnswered })
    }
}

@Composable
private fun Asked(question: Question) {
    val colors = MaterialTheme.colorScheme
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val header = question.header ?: if (question.isPlan) "Plan to review" else null
        if (header != null) Text(header, color = colors.onSurfaceVariant, style = MaterialTheme.typography.labelLarge)
        Text(question.text, style = MaterialTheme.typography.titleMedium)
        if (question.detail != null) Words(question.detail)
        for ((label, description) in question.options) {
            val isChosen = label in question.chosen
            Row(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).border(if (isChosen) 2.dp else 1.dp, if (isChosen) colors.onSurface else colors.outlineVariant, RoundedCornerShape(18.dp))
                    .clickable(role = if (question.isMultiple) Role.Checkbox else Role.RadioButton) {
                        question.chosen = if (question.isMultiple) (if (isChosen) question.chosen - label else question.chosen + label) else setOf(label)
                        // One answer is either one of these or an own one.
                        if (!question.isMultiple) question.custom = ""
                    }.semantics { selected = isChosen }.padding(horizontal = 14.dp, vertical = 12.dp),
                Arrangement.spacedBy(10.dp), Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text(label, style = MaterialTheme.typography.bodyLarge)
                    if (description != null) Text(description, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
                }
                Box(Modifier.size(22.dp).background(if (isChosen) colors.inverseSurface else Color.Transparent, CircleShape).border(1.5.dp, if (isChosen) colors.inverseSurface else colors.outline, CircleShape), Alignment.Center) {
                    if (isChosen) Icon(Icons.Check, null, Modifier.size(14.dp), colors.inverseOnSurface)
                }
            }
        }
        if (!question.isFixed) Entry(question.custom, if (question.options.isEmpty()) "Your answer" else "Something else", {
            question.custom = it
            if (!question.isMultiple && it.isNotBlank()) question.chosen = emptySet()
        })
    }
}

/** A field for a short text. */
@Composable
fun Entry(text: String, hint: String, change: (String) -> Unit, modifier: Modifier = Modifier, isSingle: Boolean = false, keyboard: KeyboardOptions = KeyboardOptions(KeyboardCapitalization.Sentences), done: KeyboardActionScope.() -> Unit = { defaultKeyboardAction(ImeAction.Done) }) {
    val colors = MaterialTheme.colorScheme
    BasicTextField(
        text, change, modifier.fillMaxWidth().background(colors.surfaceContainer, RoundedCornerShape(18.dp)).heightIn(min = 48.dp).padding(horizontal = 14.dp, vertical = 12.dp).semantics { contentDescription = hint },
        singleLine = isSingle, maxLines = if (isSingle) 1 else 5, textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface), keyboardOptions = if (isSingle) keyboard.copy(imeAction = ImeAction.Done) else keyboard, keyboardActions = KeyboardActions(onDone = done), cursorBrush = SolidColor(colors.primary),
        decorationBox = { field ->
            Box(contentAlignment = Alignment.CenterStart) {
                if (text.isEmpty()) Text(hint, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyLarge)
                field()
            }
        },
    )
}
