package com.kozu.dshremote

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.core.content.IntentCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val desk by viewModels<Desk>()
    /** Counts what other apps shared, to show the new thread that it goes to. */
    private var shared by mutableIntStateOf(0)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        window.isNavigationBarContrastEnforced = false
        if (savedInstanceState == null) take(intent)
        setContent { Look { App(desk, shared) } }
    }

    override fun onStop() {
        super.onStop()
        desk.keepDrafts()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        take(intent)
    }

    /** What another app shares goes into a new thread. Nothing is sent before the person sends it. */
    private fun take(intent: Intent) {
        // Opened again from the list of recent apps, with what was shared before.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        val files = when (intent.action) {
            Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
            Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            else -> return
        }
        if (desk.home == null) {
            desk.notice = "Pair this phone with your Mac first"
            return
        }
        desk.attachTo(desk.draft(null), files, intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString())
        shared++
    }
}

@Composable
private fun App(desk: Desk, shared: Int) {
    val owner = LocalLifecycleOwner.current
    LaunchedEffect(desk.home) { if (desk.home != null) owner.repeatOnLifecycle(Lifecycle.State.STARTED) { desk.stayConnected() } }
    val said = remember { SnackbarHostState() }
    LaunchedEffect(desk.notice) {
        val notice = desk.notice ?: return@LaunchedEffect
        said.showSnackbar(notice, withDismissAction = true)
        desk.notice = null
    }
    Box(Modifier.fillMaxSize()) {
        when {
            desk.home == null -> Connect(desk)
            desk.link == Link.REMOVED -> Removed(desk)
            else -> Screens(desk, shared)
        }
        // At the top, where it covers neither the composer nor the keyboard.
        SnackbarHost(said, Modifier.align(Alignment.TopCenter).statusBarsPadding().padding(top = 60.dp).widthIn(max = 600.dp))
    }
}

/** Each place is its kind and, for a thread or a workspace, its id. */
@Composable
private fun Screens(desk: Desk, shared: Int) {
    var tab by rememberSaveable { mutableStateOf(Tab.CHAT) }
    var places by rememberSaveable { mutableStateOf(emptyArray<String>()) }
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val kept = rememberSaveableStateHolder()
    val go = { next: Array<String> ->
        places = next
        scope.launch { drawer.close() }
        Unit
    }
    val back = { go(places.dropLast(1).toTypedArray()) }
    val paths = Paths(
        // A thread that was opened from another one takes its place.
        thread = { id -> go((places.filter { !it.startsWith("thread ") } + "thread $id").toTypedArray()) },
        project = { id -> go(arrayOf("project $id")) },
        search = { go((places.filter { it != "search" } + "search").toTypedArray()) },
        menu = { scope.launch { drawer.open() } },
        tab = { tab = it; go(emptyArray()) },
        back = back,
    )
    LaunchedEffect(shared) { if (shared > 0) paths.tab(Tab.CHAT) }
    BackHandler(places.isEmpty() && tab != Tab.CHAT) { tab = Tab.CHAT }
    BackHandler(places.isNotEmpty(), back)
    BackHandler(drawer.isOpen) { scope.launch { drawer.close() } }
    ModalNavigationDrawer(
        { ModalDrawerSheet(drawerContainerColor = MaterialTheme.colorScheme.surface) { Drawer(desk, paths) } },
        // On other screens a swipe from the edge goes back.
        drawerState = drawer, gesturesEnabled = places.isEmpty() || drawer.isOpen,
    ) {
        AnimatedContent(places.size to (places.lastOrNull() ?: "home"), transitionSpec = {
            val isDeeper = targetState.first >= initialState.first
            (slideInHorizontally(tween(260)) { if (isDeeper) it / 5 else -it / 5 } + fadeIn(tween(200))) togetherWith (slideOutHorizontally(tween(260)) { if (isDeeper) -it / 5 else it / 5 } + fadeOut(tween(160)))
        }) { (_, place) ->
            kept.SaveableStateProvider(place) {
                val id = place.substringAfter(' ')
                when (place.substringBefore(' ')) {
                    "thread" -> TalkScreen(desk, id, back) { desk.draft(null).project = desk.projectOf(id)?.id; paths.tab(Tab.CHAT) }
                    "project" -> ProjectScreen(desk, id, paths)
                    "search" -> SearchScreen(desk, paths)
                    else -> Home(desk, tab, paths)
                }
            }
        }
    }
}
