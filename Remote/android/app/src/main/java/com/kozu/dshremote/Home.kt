package com.kozu.dshremote

import android.text.format.DateUtils
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.catch

enum class Tab(val label: String, val icon: ImageVector) {
    CHAT("New thread", Icons.Chat),
    PROJECTS("Workspaces", Icons.Folder),
    THREADS("Threads", Icons.Terminal),
    QUESTIONS("Questions", Icons.Question),
}

/** Where a tap leads. */
class Paths(val thread: (String) -> Unit, val project: (String) -> Unit, val search: () -> Unit, val menu: () -> Unit, val tab: (Tab) -> Unit, val back: () -> Unit)

@Composable
fun Home(desk: Desk, tab: Tab, paths: Paths) = Stage(
    title = if (tab == Tab.CHAT) "" else tab.label,
    start = { RoundButton(Icons.Menu, "Menu", paths.menu) },
    end = { RoundButton(Icons.Search, "Search", paths.search) },
    bottom = {
        LinkNote(desk)
        if (tab != Tab.QUESTIONS) Composer(desk, null, "Start a thread", desk.standard, picksProject = true, opened = paths.thread)
        Tabs(desk, tab, paths)
    },
) { padding ->
    when (tab) {
        Tab.CHAT -> Greeting(padding)
        Tab.PROJECTS -> Projects(desk, padding, paths)
        Tab.THREADS -> Threads(desk, padding, paths)
        Tab.QUESTIONS -> LazyColumn(Modifier.fillMaxSize(), contentPadding = padding, horizontalAlignment = Alignment.CenterHorizontally) {
            items(desk.asks, { it.id }) { ask -> AskCard(desk, ask) { paths.thread(ask.thread) } }
            if (desk.asks.isEmpty()) item { Empty("Nothing waits for you. Questions, plans and approvals of every thread come here.") }
        }
    }
}

@Composable
private fun Greeting(padding: PaddingValues) = Column(Modifier.fillMaxSize().padding(padding).padding(24.dp), Arrangement.spacedBy(8.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
    Icon(painterResource(R.drawable.mark), null, Modifier.size(84.dp), Color.Unspecified)
    Text("What should we work on?", Modifier.semantics { heading() }, textAlign = TextAlign.Center, style = MaterialTheme.typography.displaySmall)
}

/** Four icons below the composer. Swiping over them goes to the next one, holding one shows what is behind it. */
@OptIn(ExperimentalFoundationApi::class, androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
private fun Tabs(desk: Desk, current: Tab, paths: Paths) {
    // The keyboard needs the room.
    if (androidx.compose.foundation.layout.WindowInsets.isImeVisible) return
    val colors = MaterialTheme.colorScheme
    val now by rememberUpdatedState(current)
    var held by remember { mutableStateOf<Tab?>(null) }
    Row(
        Modifier.widthIn(max = 420.dp).fillMaxWidth().padding(horizontal = 20.dp, vertical = 2.dp).pointerInput(Unit) {
            var moved = 0f
            detectHorizontalDragGestures({ moved = 0f }, {
                val next = now.ordinal + if (moved < 0) 1 else -1
                if (kotlin.math.abs(moved) > 48.dp.toPx()) Tab.entries.getOrNull(next)?.let(paths.tab)
            }) { _, amount -> moved += amount }
        },
    ) {
        for (tab in Tab.entries) Box(Modifier.weight(1f), Alignment.Center) {
            val isCurrent = tab == current
            val waiting = if (tab == Tab.QUESTIONS) desk.asks.size else 0
            Box(
                Modifier.size(64.dp, 48.dp).clip(CircleShape).combinedClickable(role = Role.Tab, onLongClickLabel = "Recent", onLongClick = { held = tab }) { paths.tab(tab) }
                    .semantics { selected = isCurrent; contentDescription = if (waiting > 0) "${tab.label}, $waiting open" else tab.label },
                Alignment.Center,
            ) {
                Box(Modifier.size(56.dp, 38.dp).background(if (isCurrent) colors.surfaceContainerHigh else Color.Transparent, CircleShape), Alignment.Center) {
                    Icon(tab.icon, null, Modifier.size(23.dp), if (isCurrent) colors.onSurface else colors.onSurfaceVariant)
                }
                if (waiting > 0) Text(
                    "$waiting", Modifier.align(Alignment.TopEnd).padding(end = 6.dp).widthIn(min = 18.dp).background(colors.tertiary, CircleShape).padding(horizontal = 5.dp, vertical = 1.dp),
                    colors.surface, textAlign = TextAlign.Center, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Bold,
                )
            }
            DropdownMenu(held == tab, { held = null }, shape = RoundedCornerShape(20.dp)) {
                val go = { action: () -> Unit -> { held = null; action() } }
                when (tab) {
                    Tab.PROJECTS -> desk.projects.take(5).forEach { DropdownMenuItem({ Text(it.title, maxLines = 1) }, go { paths.project(it.id) }) }
                    Tab.QUESTIONS -> desk.asks.take(5).forEach { DropdownMenuItem({ Text(desk.thread(it.thread)?.title ?: "Untitled thread", maxLines = 1) }, go { paths.thread(it.thread) }) }
                    else -> desk.recent.take(5).forEach { DropdownMenuItem({ Text(it.title ?: "Untitled thread", maxLines = 1, overflow = TextOverflow.Ellipsis) }, go { paths.thread(it.id) }) }
                }
                if (tab == Tab.QUESTIONS && desk.asks.isEmpty()) DropdownMenuItem({ Text("Nothing waits for you") }, { held = null })
            }
        }
    }
}

// ---- Lists ----

@Composable
private fun Projects(desk: Desk, padding: PaddingValues, paths: Paths) = LazyColumn(Modifier.fillMaxSize(), contentPadding = padding, horizontalAlignment = Alignment.CenterHorizontally) {
    val recent = desk.recent.associateBy { it.id }
    items(desk.projects, { it.id }) { project ->
        val device = desk.deviceOf(project)
        val threads = project.threads.mapNotNull { recent[it] }
        val waiting = threads.count { desk.isWaiting(it.id) }
        val working = threads.count { it.isRunning } - waiting
        Entry(
            project.title,
            listOfNotNull(device?.name ?: desk.home?.name, if (threads.size == 1) "1 thread" else "${threads.size} threads").joinToString(" · "),
            Icons.device(device?.icon),
            when {
                waiting > 0 -> "$waiting waiting" to MaterialTheme.colorScheme.tertiary
                working > 0 -> "$working working" to MaterialTheme.colorScheme.primary
                device?.isOnline == false -> "Offline" to MaterialTheme.colorScheme.onSurfaceVariant
                else -> null
            },
        ) { paths.project(project.id) }
    }
    if (desk.projects.isEmpty()) item { Empty(if (desk.isLoaded) "There is no workspace yet. Add one in DSH on your Mac." else "Loading…") }
}

@Composable
private fun Entry(title: String, subtitle: String, icon: ImageVector, note: Pair<String, Color>?, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.widthIn(max = 720.dp).fillMaxWidth().clickable(role = Role.Button, onClick = onClick).padding(horizontal = 20.dp, vertical = 12.dp), Arrangement.spacedBy(14.dp), Alignment.CenterVertically) {
        Box(Modifier.size(42.dp).background(colors.surfaceContainer, RoundedCornerShape(14.dp)), Alignment.Center) { Icon(icon, null, Modifier.size(21.dp), colors.onSurface) }
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(subtitle, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (note != null) Text(note.first, color = note.second, style = MaterialTheme.typography.labelLarge)
    }
}

/** Everything, or what is on one computer. The Mac itself is the empty string. */
@Composable
private fun Threads(desk: Desk, padding: PaddingValues, paths: Paths) {
    var place by rememberSaveable { mutableStateOf<String?>(null) }
    var isOpen by remember { mutableStateOf(false) }
    val chosen = desk.devices.find { it.id == place }
    val shown = desk.recent.filter { place == null || desk.deviceOf(it.id)?.id.orEmpty() == place }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = padding, horizontalAlignment = Alignment.CenterHorizontally) {
        if (desk.devices.isNotEmpty()) item("place") {
            Box(Modifier.widthIn(max = 720.dp).fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
                val name = if (place == null) "All computers" else chosen?.name ?: desk.home?.name.orEmpty()
                Chip(name, { isOpen = true }, Icons.device(chosen?.icon), opens = true)
                DropdownMenu(isOpen, { isOpen = false }, shape = RoundedCornerShape(20.dp)) {
                    val pick = { id: String? -> { place = id; isOpen = false } }
                    DropdownMenuItem({ Text("All computers") }, pick(null))
                    DropdownMenuItem({ Text(desk.home?.name.orEmpty()) }, pick(""), leadingIcon = { Icon(Icons.Computer, null, Modifier.size(20.dp)) })
                    for (device in desk.devices) DropdownMenuItem(
                        { Text(if (device.isOnline) device.name else "${device.name} (offline)") }, pick(device.id),
                        leadingIcon = { Icon(Icons.device(device.icon), null, Modifier.size(20.dp)) },
                    )
                }
            }
        }
        grouped(desk, shown, paths)
        if (shown.isEmpty()) item { Empty(if (desk.isLoaded) "There is no thread yet." else "Loading…") }
    }
}

/** Threads by what they need from the person. */
private fun LazyListScope.grouped(desk: Desk, threads: List<Thread>, paths: Paths) {
    val waiting = threads.filter { desk.isWaiting(it.id) }
    val working = threads.filter { it.isRunning && it !in waiting }
    val rest = threads - waiting.toSet() - working.toSet()
    val pinned = rest.filter { it.id in desk.pinned }
    for ((name, group) in listOf("Waiting for you" to waiting, "Working" to working, "Pinned" to pinned, "Idle" to rest - pinned.toSet())) {
        if (group.isEmpty()) continue
        item(name) { Box(Modifier.widthIn(max = 720.dp).fillMaxWidth()) { Heading(name) } }
        items(group, { it.id }) { ThreadRow(desk, it) { paths.thread(it.id) } }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun ThreadRow(desk: Desk, thread: Thread, open: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    var hasMenu by remember { mutableStateOf(false) }
    val isUnread = desk.isUnread(thread.id)
    Box(Modifier.widthIn(max = 720.dp).fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().combinedClickable(role = Role.Button, onLongClickLabel = "Actions", onLongClick = { hasMenu = true }, onClick = open).padding(horizontal = 20.dp, vertical = 12.dp),
            Arrangement.spacedBy(12.dp), Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f), Arrangement.spacedBy(2.dp)) {
                Text(thread.title ?: "Untitled thread", style = MaterialTheme.typography.bodyLarge, fontWeight = if (isUnread) FontWeight.SemiBold else null, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Row(horizontalArrangement = Arrangement.spacedBy(7.dp), verticalAlignment = Alignment.CenterVertically) {
                    when {
                        desk.isWaiting(thread.id) -> Dot(colors.tertiary)
                        thread.isRunning -> Dot(colors.primary, isPulsing = true)
                        isUnread -> Dot(colors.primary)
                    }
                    Text(listOfNotNull(desk.projectOf(thread.id)?.title, desk.deviceOf(thread.id)?.name).joinToString(" · "), color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            Text(told(thread.at), color = colors.onSurfaceVariant, style = MaterialTheme.typography.labelMedium)
        }
        ThreadMenu(desk, thread.id, hasMenu, { hasMenu = false })
    }
}

@Composable
private fun told(time: Long): String {
    val context = LocalContext.current
    val flags = if (DateUtils.isToday(time)) DateUtils.FORMAT_SHOW_TIME else DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH
    return DateUtils.formatDateTime(context, time, flags)
}

/** What can be done with a thread. `left` is called when it is put away. */
@Composable
fun ThreadMenu(desk: Desk, id: String, isOpen: Boolean, close: () -> Unit, left: () -> Unit = {}) {
    var name by rememberSaveable { mutableStateOf<String?>(null) }
    val isPinned = id in desk.pinned
    DropdownMenu(isOpen, close, offset = DpOffset(12.dp, 0.dp), shape = RoundedCornerShape(20.dp)) {
        @Composable
        fun entry(text: String, icon: ImageVector, action: () -> Unit) = DropdownMenuItem({ Text(text) }, { close(); action() }, leadingIcon = { Icon(icon, null, Modifier.size(20.dp)) })
        entry("Rename", Icons.Edit) { name = desk.thread(id)?.title.orEmpty() }
        entry(if (isPinned) "Unpin" else "Pin", Icons.Pin) { desk.setPinned(id, !isPinned) }
        entry("Archive", Icons.Archive) { desk.archive(id); left() }
    }
    name?.let { text ->
        AlertDialog(
            { name = null }, { TextButton({ desk.rename(id, text.trim()); name = null }, enabled = text.isNotBlank()) { Text("Rename") } },
            dismissButton = { TextButton({ name = null }) { Text("Cancel") } }, title = { Text("Rename thread") }, text = { Entry(text, "Title", { name = it }, isSingle = true) },
        )
    }
}

// ---- Further screens ----

@Composable
fun ProjectScreen(desk: Desk, id: String, paths: Paths) {
    val project = desk.projects.find { it.id == id }
    val device = project?.let(desk::deviceOf)
    Stage(
        title = project?.title ?: "Workspace",
        subtitle = device?.name ?: desk.home?.name,
        start = { RoundButton(Icons.Back, "Back", paths.back) },
        bottom = {
            LinkNote(desk, device)
            Composer(desk, null, "Start a thread here", desk.standard, project = project, opened = paths.thread)
        },
    ) { padding ->
        val shown = desk.recent.filter { it.id in project?.threads.orEmpty() }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = padding, horizontalAlignment = Alignment.CenterHorizontally) {
            grouped(desk, shown, paths)
            if (shown.isEmpty()) item { Empty("There is no thread here yet.") }
        }
    }
}

@Composable
fun SearchScreen(desk: Desk, paths: Paths) {
    val colors = MaterialTheme.colorScheme
    var query by rememberSaveable { mutableStateOf("") }
    var found by remember { mutableStateOf<List<Found>>(emptyList()) }
    var isSearching by remember { mutableStateOf(false) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    LaunchedEffect(query, desk.link) {
        found = emptyList()
        isSearching = query.isNotBlank()
        if (query.isBlank()) return@LaunchedEffect
        delay(250)
        desk.search(query.trim()).catch { desk.notice = it.message }.collect { found = it }
        isSearching = false
    }
    Column(Modifier.fillMaxSize().background(colors.surface).safeDrawingPadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            RoundButton(Icons.Back, "Back", paths.back, color = colors.surfaceContainer)
            Entry(query, "Search your threads", { query = it }, Modifier.weight(1f).focusRequester(focus), isSingle = true)
        }
        LinkNote(desk)
        LazyColumn(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
            if (query.isBlank()) items(desk.recent.take(20), { it.id }) { ThreadRow(desk, it) { paths.thread(it.id) } }
            else items(found, { it.thread }) { match ->
                Row(Modifier.widthIn(max = 720.dp).fillMaxWidth().clickable(role = Role.Button) { paths.thread(match.thread) }.padding(horizontal = 20.dp, vertical = 12.dp), Arrangement.spacedBy(12.dp)) {
                    Column(Modifier.weight(1f)) {
                        Text(match.title ?: "Untitled thread", style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        val snippet = buildAnnotatedString {
                            append(match.snippet)
                            for (mark in match.marks) if (mark.first >= 0 && mark.last < match.snippet.length && !mark.isEmpty()) addStyle(SpanStyle(colors.onSurface, fontWeight = FontWeight.Bold), mark.first, mark.last + 1)
                        }
                        Text(snippet, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                    desk.thread(match.thread)?.let { Text(told(it.at), color = colors.onSurfaceVariant, style = MaterialTheme.typography.labelMedium) }
                }
            }
            if (query.isNotBlank() && found.isEmpty()) item { Empty(if (isSearching) "Searching…" else "Nothing found.") }
        }
    }
}

/** The menu on the left: the latest threads, the search, and the Mac that this phone belongs to. */
@Composable
fun ColumnScope.Drawer(desk: Desk, paths: Paths) {
    val colors = MaterialTheme.colorScheme
    var isLeaving by rememberSaveable { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 12.dp, top = 16.dp, bottom = 8.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        Dot(if (desk.link == Link.ONLINE) Color(0xFF3AA66B) else colors.tertiary)
        Column(Modifier.weight(1f)) {
            Text(desk.home?.name.orEmpty(), style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(if (desk.link == Link.ONLINE) "Connected" else "Not connected", color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
        }
        TextButton({ isLeaving = true }) { Text("Unpair", color = colors.onSurfaceVariant) }
    }
    LazyColumn(Modifier.weight(1f)) {
        val pinned = desk.recent.filter { it.id in desk.pinned }
        if (pinned.isNotEmpty()) item { Heading("Pinned") }
        items(pinned, { it.id }) { ThreadRow(desk, it) { paths.thread(it.id) } }
        item { Heading("Recent") }
        items((desk.recent - pinned.toSet()).take(50), { it.id }) { ThreadRow(desk, it) { paths.thread(it.id) } }
    }
    Row(Modifier.padding(12.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f).heightIn(min = 48.dp).clip(CircleShape).background(colors.surfaceContainer).clickable(role = Role.Button, onClick = paths.search).padding(horizontal = 16.dp),
            Arrangement.spacedBy(10.dp), Alignment.CenterVertically,
        ) {
            Icon(Icons.Search, null, Modifier.size(20.dp), colors.onSurfaceVariant)
            Text("Search", color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyLarge)
        }
        RoundButton(Icons.New, "New thread", { paths.tab(Tab.CHAT) }, color = colors.inverseSurface, tint = colors.inverseOnSurface)
    }
    if (isLeaving) AlertDialog(
        { isLeaving = false }, { TextButton({ isLeaving = false; desk.leave() }) { Text("Unpair", color = colors.error) } },
        dismissButton = { TextButton({ isLeaving = false }) { Text("Cancel") } }, title = { Text("Unpair this phone?") },
        text = { Text("It forgets ${desk.home?.name}, and messages that you have not sent. To use it again, scan a new code on your Mac. Your threads stay as they are.") },
    )
}
