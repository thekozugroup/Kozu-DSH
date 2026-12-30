package com.kozu.dshremote

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.launch

/** One thread. */
@Composable
fun TalkScreen(desk: Desk, id: String, back: () -> Unit, start: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val talk = remember(id) { desk.talk(id) }
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    var hasMenu by remember { mutableStateOf(false) }
    val device = desk.deviceOf(id)
    LaunchedEffect(talk) { desk.follow(talk) }
    LaunchedEffect(talk.lastTurn, desk.isUnread(id)) { desk.read(id, talk.lastTurn) }

    Stage(
        title = talk.title ?: desk.thread(id)?.title ?: "New thread",
        subtitle = listOfNotNull(desk.projectOf(id)?.title, device?.name ?: desk.home?.name).joinToString(" · "),
        start = { RoundButton(Icons.Back, "Back", back) },
        end = {
            ButtonPair {
                RoundButton(Icons.New, "New thread", start)
                Box {
                    RoundButton(Icons.More, "More", { hasMenu = true })
                    ThreadMenu(desk, id, hasMenu, { hasMenu = false }, back)
                }
            }
        },
        bottom = {
            LinkNote(desk, device)
            // The composer keeps its height, and a card scrolls in what is left.
            for (ask in desk.asks.filter { it.thread == id }) key(ask.id) { AskCard(desk, ask, Modifier.weight(1f, fill = false)) }
            talk.queue.forEachIndexed { index, item -> Waiting(desk, id, item, talk.isRunning, talk.isRunning || index == 0) }
            Composer(desk, id, if (talk.isRunning) "Add to the queue" else "Reply", talk.model ?: desk.standard, isRunning = talk.isRunning)
        },
    ) { padding ->
        val isAway by remember { derivedStateOf { list.firstVisibleItemIndex > 1 } }
        val items = talk.items.asReversed()
        LazyColumn(Modifier.fillMaxSize(), list, padding, reverseLayout = true, horizontalAlignment = Alignment.CenterHorizontally) {
            // Always the lowest one. The list keeps its place by its lowest item, so whoever is here stays at the end while more arrives above it.
            item("end") {
                Row(Modifier.wide().heightIn(min = 8.dp).padding(horizontal = 20.dp, vertical = if (talk.isRunning) 12.dp else 0.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
                    if (talk.isRunning) {
                        val isWaiting = desk.isWaiting(id)
                        Dot(if (isWaiting) colors.tertiary else colors.primary, isPulsing = !isWaiting)
                        Text(if (isWaiting) "Waiting for you" else "Working…", color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
            itemsIndexed(talk.live.asReversed(), { _, item -> item.key }) { _, item -> Shown(desk, id, item, isLast = false) }
            itemsIndexed(items, { _, item -> item.key }) { index, item ->
                Shown(desk, id, item, isLast = if (index == 0) !talk.isRunning else items[index - 1] is Item.Said)
            }
            if (talk.hasEarlier) item("earlier") {
                LaunchedEffect(talk.firstSeq, desk.link) { desk.earlier(talk) }
                Box(Modifier.fillMaxWidth().padding(24.dp), Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp), colors.onSurfaceVariant, 2.dp) }
            }
        }
        if (!talk.isLoaded) Box(Modifier.fillMaxSize().padding(padding), Alignment.Center) { if (desk.link != Link.OFFLINE) CircularProgressIndicator(Modifier.size(28.dp), colors.onSurfaceVariant, 2.dp) }
        if (isAway) Surface(Modifier.align(Alignment.BottomCenter).padding(padding), CircleShape, colors.raised, shadowElevation = 4.dp) {
            RoundButton(Icons.Down, "To the end", { scope.launch { list.animateScrollToItem(0) } })
        }
    }
}

private fun Modifier.wide() = widthIn(max = 720.dp).fillMaxWidth()

@Composable
private fun Waiting(desk: Desk, thread: String, item: Queued, isRunning: Boolean, isSendable: Boolean) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.wide().padding(horizontal = 16.dp).background(colors.surfaceContainerLow, RoundedCornerShape(18.dp)).padding(start = 14.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(item.text.ifEmpty { "Attachment" }, Modifier.weight(1f), colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (isSendable) Text("Send now", Modifier.clip(CircleShape).clickable(role = Role.Button) { desk.sendNow(thread, item.id, isRunning) }.padding(horizontal = 10.dp, vertical = 14.dp), style = MaterialTheme.typography.labelLarge)
        RoundButton(Icons.Close, "Remove from the queue", { desk.unqueue(thread, item.id) }, color = Color.Transparent, tint = colors.onSurfaceVariant, size = 36)
    }
}

/** `isLast` is set on the last answer of a turn. */
@Composable
private fun Shown(desk: Desk, thread: String, item: Item, isLast: Boolean) {
    val colors = MaterialTheme.colorScheme
    Box(Modifier.wide().padding(horizontal = 20.dp, vertical = 8.dp)) {
        when (item) {
            is Item.Said -> Said(desk, thread, item)
            is Item.Answer -> Column {
                Words(item.text)
                if (isLast) {
                    val clipboard = LocalClipboardManager.current
                    RoundButton(Icons.Copy, "Copy the answer", { clipboard.setText(AnnotatedString(item.text)) }, Modifier.offset((-13).dp), Color.Transparent, colors.onSurfaceVariant)
                }
            }
            is Item.Thought -> Folded("Thought", item.key) { Text(item.text, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium) }
            is Item.Work -> Work(item)
            is Item.Note -> Text(item.text, color = if (item.isProblem) colors.error else colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Said(desk: Desk, thread: String, item: Item.Said) {
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().padding(start = 48.dp), Arrangement.spacedBy(6.dp), Alignment.End) {
        if (item.pictures.isNotEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            for (picture in item.pictures) Shot(desk, thread, picture, isAlone = item.pictures.size == 1)
        }
        for (name in item.files) Row(Modifier.background(colors.surfaceContainer, RoundedCornerShape(14.dp)).padding(horizontal = 12.dp, vertical = 10.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            Icon(Icons.File, null, Modifier.size(18.dp), colors.onSurfaceVariant)
            Text(name, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (item.text.isNotEmpty()) SelectionContainer {
            Text(item.text, Modifier.background(colors.primaryContainer, RoundedCornerShape(22.dp)).padding(horizontal = 16.dp, vertical = 11.dp), colors.onPrimaryContainer, style = MaterialTheme.typography.bodyLarge)
        }
    }
}

@Composable
private fun Shot(desk: Desk, thread: String, picture: Picture, isAlone: Boolean) {
    val image by produceState<ImageBitmap?>(null, picture.id, desk.link) { if (value == null) value = desk.picture(thread, picture) }
    var isLarge by rememberSaveable { mutableStateOf(false) }
    val ratio = (picture.width.toFloat() / picture.height.coerceAtLeast(1)).coerceIn(0.5f, 2f)
    Box(
        (if (isAlone) Modifier.widthIn(max = if (ratio < 1) 180.dp else 260.dp).aspectRatio(ratio) else Modifier.size(104.dp))
            .clip(RoundedCornerShape(18.dp)).background(MaterialTheme.colorScheme.surfaceContainer).clickable(onClickLabel = "Enlarge", role = Role.Button) { isLarge = true }.semantics { contentDescription = "Attached picture" },
    ) { image?.let { Image(it, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop) } }
    if (isLarge) Dialog({ isLarge = false }, DialogProperties(usePlatformDefaultWidth = false)) {
        Box(Modifier.fillMaxSize().background(Color.Black).clickable(onClickLabel = "Close") { isLarge = false }, Alignment.Center) {
            image?.let { Image(it, "Attached picture", Modifier.fillMaxSize(), contentScale = ContentScale.Fit) }
        }
    }
}

/** One grey line that opens when it is tapped. */
@Composable
private fun Folded(title: String, key: String, isProblem: Boolean = false, content: @Composable () -> Unit) {
    val colors = MaterialTheme.colorScheme
    var isOpen by rememberSaveable(key = key) { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            Modifier.heightIn(min = 32.dp).clip(RoundedCornerShape(10.dp)).clickable(role = Role.Button) { isOpen = !isOpen }.semantics { stateDescription = if (isOpen) "Open" else "Closed" },
            Arrangement.spacedBy(6.dp), Alignment.CenterVertically,
        ) {
            Text(title, Modifier.weight(1f, fill = false), if (isProblem) colors.error else colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Icon(if (isOpen) Icons.Down else Icons.Right, null, Modifier.size(16.dp), colors.onSurfaceVariant)
        }
        if (isOpen) content()
    }
}

@Composable
private fun Work(work: Item.Work) {
    val single = work.tools.singleOrNull()
    if (single != null) return Used(single)
    val last = work.tools.last()
    Folded("${work.tools.size} steps · ${last.summary.ifEmpty { last.name }}", work.key) {
        Column(Modifier.padding(start = 12.dp), Arrangement.spacedBy(6.dp)) { for (tool in work.tools) Used(tool) }
    }
}

@Composable
private fun Used(tool: Tool) = Folded(listOf(tool.name, tool.summary).filter { it.isNotEmpty() }.joinToString("  "), tool.id, tool.isFailed) {
    Column(Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState()), Arrangement.spacedBy(6.dp)) {
        Code(tool.input)
        if (!tool.output.isNullOrBlank()) Code(tool.output)
    }
}

/** Says so when what is on the screen may be old. `device` is the one that this screen is about. */
@Composable
fun LinkNote(desk: Desk, device: Device? = null) {
    val colors = MaterialTheme.colorScheme
    val context = androidx.compose.ui.platform.LocalContext.current
    val text = when {
        desk.link == Link.OFFLINE -> "Your Mac does not answer. Is it awake, and is Tailscale on?"
        desk.link == Link.CONNECTING -> "Connecting…"
        device != null && !device.isOnline -> "${device.name} is not connected"
        else -> return
    }
    val tailscale = remember { context.packageManager.getLaunchIntentForPackage("com.tailscale.ipn") }
    val opens = desk.link == Link.OFFLINE && tailscale != null
    Row(
        Modifier.padding(horizontal = 16.dp, vertical = 4.dp).clip(RoundedCornerShape(18.dp)).background(colors.surfaceContainer).clickable(opens, "Open Tailscale", Role.Button) { context.startActivity(tailscale) }.padding(PaddingValues(horizontal = 14.dp, vertical = 10.dp)),
        Arrangement.spacedBy(8.dp), Alignment.CenterVertically,
    ) {
        Dot(if (desk.link == Link.CONNECTING) colors.primary else colors.tertiary, isPulsing = desk.link == Link.CONNECTING)
        Text(text, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodyMedium)
        if (opens) Text("Open", color = colors.primary, style = MaterialTheme.typography.labelLarge)
    }
}
