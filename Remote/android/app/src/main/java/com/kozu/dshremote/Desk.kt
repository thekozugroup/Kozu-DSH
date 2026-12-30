package com.kozu.dshremote

import android.app.Application
import android.net.Uri
import android.util.Base64
import android.util.LruCache
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.TimeZone
import java.util.UUID
import javax.net.ssl.SSLException
import kotlinx.coroutines.flow.first
import org.json.JSONException

data class Thread(val id: String, val title: String?, val at: Long, val isRunning: Boolean)

data class Project(val id: String, val title: String, val threads: List<String>)

data class Device(val id: String, val name: String, val icon: String, val isOnline: Boolean, val projects: Set<String>, val threads: Set<String>)

data class ModelGroup(val provider: String, val name: String, val models: List<Model>)

data class Model(val id: String, val name: String, val description: String?, val efforts: List<Pair<String, String>>, val effort: String?)

/** Something an agent waits for. */
sealed interface Ask {
    val id: String
    val thread: String

    data class Approval(override val id: String, override val thread: String, val tool: String, val callId: String, val reason: String) : Ask
    data class Questions(override val id: String, override val thread: String, val questions: List<Question>) : Ask
}

data class Question(val id: String, val header: String?, val text: String, val detail: String?, val options: List<Pair<String, String?>>, val isMultiple: Boolean, val isPlan: Boolean, val isFixed: Boolean) {
    /** What was answered so far. It is kept here so that it outlives the screen. */
    var chosen by mutableStateOf<Set<String>>(emptySet())
    var custom by mutableStateOf("")

    val isAnswered get() = chosen.isNotEmpty() || custom.isNotBlank()
}

/** What stands in a composer that was not sent yet. */
class Draft {
    var text by mutableStateOf(TextFieldValue(""))
    val attachments = mutableStateListOf<Attachment>()
    var isSending by mutableStateOf(false)
    /** How many attachments are still being read. */
    var loading by mutableIntStateOf(0)
    /** For a new thread. */
    var project by mutableStateOf<String?>(null)
    var model by mutableStateOf<Choice?>(null)
    /** The workspace and the id of a new thread that has no message yet, because sending it failed. */
    var begun: Pair<String, String>? = null
    private var tried: Pair<Any, String>? = null

    val isEmpty get() = text.text.isBlank() && attachments.isEmpty()

    /** DSH takes a message with the same id only once, so sending the same one again after a break in the connection is safe. A changed one gets a new id, or DSH would drop it. */
    fun request(): String {
        val what = text.text to attachments.toList()
        return (tried?.takeIf { it.first == what } ?: (what to UUID.randomUUID().toString()).also { tried = it }).second
    }

    fun add(said: String) {
        val all = listOf(text.text.trimEnd(), said).filter { it.isNotEmpty() }.joinToString(" ")
        text = TextFieldValue(all, TextRange(all.length))
    }

    fun clear() {
        text = TextFieldValue("")
        attachments.forEach { it.discard() }
        attachments.clear()
        project = null
        model = null
        begun = null
        tried = null
    }
}

enum class Link { CONNECTING, ONLINE, OFFLINE, REMOVED }

/** Everything the app knows of the Mac's DSH, and what it can ask of it. */
class Desk(app: Application) : AndroidViewModel(app) {
    private val store = HomeStore(app)

    var home by mutableStateOf(store.home)
        private set
    var link by mutableStateOf(Link.CONNECTING)
        private set
    /** Said once, at the bottom of the screen. */
    var notice by mutableStateOf<String?>(null)

    private val threads = mutableStateMapOf<String, Thread>()
    var projects by mutableStateOf<List<Project>>(emptyList())
        private set
    var devices by mutableStateOf<List<Device>>(emptyList())
        private set
    var pinned by mutableStateOf<Set<String>>(emptySet())
        private set
    private var archived by mutableStateOf<Set<String>>(emptySet())
    private val unread = mutableStateMapOf<String, Boolean>()
    val asks = mutableStateListOf<Ask>()
    var groups by mutableStateOf<List<ModelGroup>>(emptyList())
        private set
    var standard by mutableStateOf<Choice?>(null)
        private set
    /** Whether the lists were loaded at least once. */
    var isLoaded by mutableStateOf(false)
        private set

    /** Newest first. */
    val recent by derivedStateOf { threads.values.filter { it.id !in archived }.sortedByDescending { it.at } }

    private var hub: Hub? = null
    private val mux = MutableStateFlow<Mux?>(null)
    /** The event stream that answers belong to. */
    private var client = ""
    /** What was open before the connection broke off, with the answers that were not sent yet. */
    private var former: List<Ask> = emptyList()
    // shortcut: only the text outlives the app; keep the files, too, when losing a picked photo turns out to matter.
    private val drafts = HashMap(store.drafts.mapValues { (_, text) -> Draft().apply { add(text) } })
    private val talks = LruCache<String, Talk>(4)
    private val pictures = object : LruCache<String, ImageBitmap>(64 shl 20) {
        override fun sizeOf(key: String, value: ImageBitmap) = value.width * value.height * 4
    }
    private var refreshing: Job? = null

    init {
        clearAttachments(app)
        home?.let { hub = Hub(it.address, it.fingerprint) }
    }

    fun thread(id: String): Thread? = threads[id]
    fun projectOf(thread: String): Project? = projects.find { thread in it.threads }
    /** Null for what is on the Mac itself. */
    fun deviceOf(thread: String): Device? = devices.find { thread in it.threads }
    fun deviceOf(project: Project): Device? = devices.find { project.id in it.projects }
    fun isUnread(thread: String) = unread[thread] == true
    fun isWaiting(thread: String) = asks.any { it.thread == thread }
    fun talk(id: String): Talk = talks[id] ?: Talk(id).also { talks.put(id, it) }
    fun draft(thread: String?): Draft = drafts.getOrPut(thread.orEmpty()) { Draft() }
    /** Android may end the app once it is off the screen. */
    fun keepDrafts() { store.drafts = drafts.mapValues { it.value.text.text }.filterValues { it.isNotBlank() } }
    /** Where a new thread goes. The first one, if none was chosen. */
    fun projectFor(draft: Draft): Project? = if (draft.project == null) projects.firstOrNull() else projects.find { it.id == draft.project }
    fun nameOf(choice: Choice?): String? = choice?.let { wanted ->
        groups.find { it.provider == wanted.provider }?.models?.find { it.id == wanted.model }?.name ?: wanted.model
    }

    // ---- Pairing ----

    var isPairing by mutableStateOf(false)
        private set

    fun pair(code: String) {
        val invitation = Invitation.parse(code)
        if (invitation == null) {
            notice = "This is not a code of DSH Remote"
            return
        }
        if (isPairing) return
        isPairing = true
        viewModelScope.launch {
            var next: Hub? = null
            try {
                next = withContext(Dispatchers.IO) {
                    Identity.renew()
                    Hub(invitation.address, invitation.fingerprint)
                }
                val name = next.pair(invitation.secret, phoneName(getApplication()))
                hub = next
                link = Link.CONNECTING
                home = Home(invitation.address, invitation.fingerprint, name).also { store.home = it }
            } catch (error: Exception) {
                next?.close()
                Identity.forget()
                notice = when (error) {
                    is CancellationException -> throw error
                    is Refusal -> error.message
                    is SSLException -> "Another computer answered than the one that made this code. Make a new code on your Mac."
                    is IOException -> "Your Mac does not answer. Is Tailscale on, on this phone and on the Mac?"
                    else -> "This phone could not make a key: ${error.message}"
                }
            } finally {
                isPairing = false
            }
        }
    }

    /** The Mac forgets this phone, and this phone the Mac. */
    fun leave() {
        val left = hub
        viewModelScope.launch {
            left?.leave()
            left?.close()
            // Not the key of a pairing that began in the meantime.
            if (home == null && !isPairing) Identity.forget()
        }
        hub = null
        store.home = null
        home = null
        threads.clear(); unread.clear(); asks.clear(); drafts.values.forEach { it.clear() }; drafts.clear(); keepDrafts(); talks.evictAll(); pictures.evictAll()
        projects = emptyList(); devices = emptyList(); pinned = emptySet(); archived = emptySet(); groups = emptyList(); isLoaded = false
    }

    // ---- Connection ----

    /** Runs while the app is on the screen. */
    suspend fun stayConnected() {
        var failures = 0
        // It was connected when the app left the screen.
        if (link == Link.ONLINE) link = Link.CONNECTING
        while (true) {
            val hub = hub ?: return
            val socket = hub.connect()
            try {
                coroutineScope {
                    launch { socket.stream("\$events").collect(::heard) }
                    launch { socket.stream("workspace/follow").collect(::filed) }
                    launch { socket.stream("sessionStatus/follow").collect(::marked) }
                    launch { describe(hub.devices()) }
                    list(hub)
                    isLoaded = true
                    link = Link.ONLINE
                    failures = 0
                    mux.value = socket
                    runCatching { catalogue(hub) }.onFailure { if (it is CancellationException) throw it }
                }
            } catch (error: Refusal) {
                if (error.isUnpaired) {
                    link = Link.REMOVED
                    return
                }
                notice = error.message
            } catch (_: IOException) {
                // Said by `link`.
            } catch (_: JSONException) {
                notice = STRANGE
            } finally {
                mux.value = null
                socket.close()
            }
            link = if (failures++ == 0) Link.CONNECTING else Link.OFFLINE
            delay((500L shl failures.coerceAtMost(4)))
        }
    }

    private suspend fun list(hub: Hub) {
        val items = (hub.call("session/list", "_request" to JSONObject()) as JSONObject).getJSONArray("items").objects()
        val seen = items.map { it.getString("sessionId") }.toSet()
        threads.keys.retainAll(seen)
        items.forEach(::add)
    }

    private fun add(summary: JSONObject) {
        val id = summary.getString("sessionId")
        // One that nobody wrote in yet, or one that works for another thread.
        if (summary.optBoolean("blank") || summary.text("parentSessionId") != null) {
            threads.remove(id)
            return
        }
        val values = summary.optJSONObject("projections")?.optJSONObject("values")
        val prompted = values?.optJSONObject("sessionListMetadata")?.optLong("lastPromptAt") ?: 0
        threads[id] = Thread(id, values?.text("title"), if (prompted > 0) prompted else summary.optLong("updatedAt"), summary.optBoolean("running"))
    }

    /** Titles have no event of their own. */
    private fun refresh() {
        refreshing?.cancel()
        refreshing = viewModelScope.launch {
            delay(1500)
            runCatching { hub?.let { list(it) } }
        }
    }

    private fun heard(frame: JSONObject) {
        when (frame.optString("type")) {
            "ready" -> {
                client = frame.getString("clientId")
                // The Mac tells again what is still open.
                former = asks.toList()
                asks.clear()
            }
            "cancel" -> asks.removeAll { it.id == frame.optString("eventId") }
            "waterfall" -> askOf(frame)?.let { ask -> if (ask !in asks) asks += former.find { it == ask } ?: ask }
            "emit" -> {
                val args = frame.optJSONArray("args") ?: return
                val id = args.optString(0)
                when (frame.optString("event")) {
                    "api-session/added" -> args.optJSONObject(0)?.let(::add)
                    "api-session/removed" -> threads.remove(id)
                    "api-session/status" -> {
                        val thread = threads[id]
                        if (thread != null) threads[id] = thread.copy(isRunning = args.optBoolean(1))
                        // The first message of a thread makes it worth listing, and the end of a turn may bring its title.
                        if (thread?.title == null || !args.optBoolean(1)) refresh()
                    }
                    "api-session/error" -> notice = args.optString(1)
                    "dshRemote/state" -> args.optJSONObject(0)?.let(::describe)
                    "llm/models-updated", "llm/adapters-updated" -> viewModelScope.launch { runCatching { hub?.let { catalogue(it) } } }
                }
            }
        }
    }

    private fun filed(frame: JSONObject) {
        fun project(item: JSONObject) = Project(item.getString("workspaceId"), item.optString("title"), item.optJSONArray("sessionIds").strings())
        when (frame.optString("type")) {
            "baseline", "replace" -> frame.getJSONObject("value").let { value ->
                projects = value.getJSONArray("items").objects().map(::project)
                archived = value.optJSONArray("archivedSessionIds").strings().toSet()
                pinned = value.optJSONArray("pinnedSessionIds").strings().toSet()
            }
            "upsert" -> project(frame.getJSONObject("workspace")).let { next ->
                projects = if (projects.any { it.id == next.id }) projects.map { if (it.id == next.id) next else it } else listOf(next) + projects
            }
            "remove" -> projects = projects.filter { it.id != frame.optString("workspaceId") }
            "order" -> frame.optJSONArray("workspaceIds").strings().let { order -> projects = projects.sortedBy { order.indexOf(it.id).let { at -> if (at < 0) order.size else at } } }
            "archived" -> archived = frame.optJSONArray("archivedSessionIds").strings().toSet()
            "pinned" -> pinned = frame.optJSONArray("pinnedSessionIds").strings().toSet()
        }
    }

    private fun marked(frame: JSONObject) {
        val states = if (frame.optString("type") == "baseline") frame.optJSONArray("items").objects() else listOfNotNull(frame.optJSONObject("state"))
        for (state in states) unread[state.getString("sessionId")] = state.optBoolean("manualUnread") || state.optInt("completedTurn") > state.optInt("readTurn")
    }

    private fun describe(state: JSONObject) {
        devices = state.optJSONArray("devices").objects().map {
            Device(
                it.getString("id"), it.optString("name"), it.optJSONObject("icon")?.optString("name").orEmpty(), it.optBoolean("online"),
                it.optJSONArray("workspaceIds").strings().toSet(), it.optJSONArray("sessionIds").strings().toSet(),
            )
        }
    }

    private suspend fun catalogue(hub: Hub) {
        val said = hub.call("models/catalog") as JSONObject
        standard = choiceOf(said.optJSONObject("default"))
        groups = said.optJSONArray("groups").objects().map { group ->
            ModelGroup(group.getString("id"), group.optString("name"), group.optJSONArray("models").objects().map { model ->
                val reasoning = model.optJSONObject("reasoning")
                Model(
                    model.getString("id"), model.optString("name"), model.text("description"),
                    reasoning?.optJSONArray("efforts").objects().map { it.getString("id") to it.optString("name") }, reasoning?.text("defaultEffort"),
                )
            })
        }
    }

    // ---- One thread ----

    /** Keeps a thread up to date for as long as it is on the screen. */
    suspend fun follow(talk: Talk) = mux.collectLatest { mux ->
        if (mux == null) return@collectLatest
        val address = json("kind" to "session", "sessionId" to talk.id)
        while (true) {
            try {
                mux.stream("session/follow", "request" to json("address" to address, "maxMessages" to PAGE, "assistantStream" to true)).collect(talk::accept)
                // It ends when the connection to the device does, and can be opened again.
                delay(500)
            } catch (error: Refusal) {
                notice = error.message
                delay(5000)
            } catch (_: JSONException) {
                notice = STRANGE
                delay(5000)
            } catch (_: IOException) {
                return@collectLatest
            }
        }
    }

    suspend fun earlier(talk: Talk) {
        val before = talk.firstSeq ?: return
        attempt { talk.prepend(it.request("session/events", "address" to json("kind" to "session", "sessionId" to talk.id), "beforeSeq" to before, "maxMessages" to PAGE)) }
    }

    fun read(thread: String, turn: Int) {
        if (unread[thread] != true) return
        viewModelScope.launch { attempt { it.call("sessionStatus/mark", "sessionId" to thread, "action" to json("type" to "read", "throughTurn" to turn)) } }
    }

    suspend fun picture(thread: String, picture: Picture): ImageBitmap? {
        pictures[picture.id]?.let { return it }
        val hub = hub ?: return null
        return try {
            val data = hub.request("session/attachment", "sessionId" to thread, "attachment" to JSONObject(picture.reference)).getString("data")
            withContext(Dispatchers.Default) { decode(Base64.decode(data, Base64.DEFAULT)) }.also { pictures.put(picture.id, it) }
        } catch (_: IOException) {
            null
        } catch (_: Refusal) {
            null
        }
    }

    /** What an approval is about, for where its thread is not open. */
    suspend fun tool(ask: Ask.Approval): Tool? {
        talks[ask.thread]?.tool(ask.callId)?.let { return it }
        val page = hub?.request("session/events", "address" to json("kind" to "session", "sessionId" to ask.thread), "maxMessages" to 10) ?: return null
        return Talk(ask.thread).apply { prepend(page) }.tool(ask.callId)
    }

    // ---- What the person does ----

    /** Returns nothing when it did not work, and then says why. */
    private suspend fun <T> attempt(action: suspend (Hub) -> T): T? {
        val hub = hub ?: return null
        return try {
            action(hub)
        } catch (error: Refusal) {
            if (error.isUnpaired) link = Link.REMOVED else notice = error.message
            null
        } catch (_: IOException) {
            notice = "Your Mac does not answer"
            null
        } catch (_: JSONException) {
            notice = STRANGE
            null
        }
    }

    fun attachTo(draft: Draft, uris: List<Uri>, said: String? = null) {
        viewModelScope.launch {
            // A message that is on its way is not changed any more.
            snapshotFlow { draft.isSending }.first { !it }
            said?.let(draft::add)
            draft.loading++
            try {
                for (uri in uris) {
                    if (draft.attachments.size >= MOST) {
                        notice = "A message can have $MOST attachments"
                        break
                    }
                    try {
                        draft.attachments += attach(getApplication(), uri)
                    } catch (error: Exception) {
                        if (error is CancellationException) throw error
                        notice = if (error is Refusal) error.message else "This file cannot be read"
                    }
                }
            } finally {
                draft.loading--
            }
        }
    }

    /**
     * Send what is in a composer. Until DSH has the message, it stays there.
     * `opened` then gets the id of a new thread.
     */
    fun send(thread: String?, opened: (String) -> Unit = {}) {
        val draft = draft(thread)
        if (draft.isSending || draft.loading > 0 || draft.isEmpty) return
        draft.isSending = true
        viewModelScope.launch {
            try {
                attempt { hub ->
                    try {
                        val id = thread ?: begin(hub, draft)
                        val content = JSONArray()
                        if (draft.text.text.isNotBlank()) content.put(json("type" to "text", "text" to draft.text.text.trim()))
                        for (attachment in draft.attachments) {
                            content.put(
                                if (attachment.jpeg != null) {
                                    json("type" to "image", "mediaType" to "image/jpeg", "name" to attachment.name, "data" to withContext(Dispatchers.Default) { Base64.encodeToString(attachment.jpeg, Base64.NO_WRAP) })
                                } else json("type" to "file", "receiptId" to hub.upload(id, attachment.name, attachment.file!!)),
                            )
                        }
                        hub.request("session/prompt", "requestId" to draft.request(), "sessionId" to id, "mode" to "queue", "content" to content, "clientTimeZone" to TimeZone.getDefault().id)
                        draft.clear()
                        threads[id]?.let { threads[id] = it.copy(at = System.currentTimeMillis()) }
                        if (thread == null) opened(id)
                    } catch (error: Refusal) {
                        draft.begun = null
                        throw error
                    }
                }
            } finally {
                draft.isSending = false
            }
        }
    }

    private suspend fun begin(hub: Hub, draft: Draft): String {
        val project = projectFor(draft) ?: throw Refusal("app/no-project", if (projects.isEmpty()) "Add a workspace on your Mac first" else "This workspace is not there any more. Choose another one")
        // It is used once more only after a broken connection. If DSH refuses the message, the next try gets a new one.
        val id = draft.begun?.takeIf { it.first == project.id }?.second ?: hub.request("session/create", "workspaceId" to project.id).getString("sessionId")
        draft.begun = project.id to id
        draft.model?.let { choose(hub, id, it) }
        return id
    }

    private suspend fun choose(hub: Hub, thread: String, choice: Choice) {
        hub.request("session/selectModel", "sessionId" to thread, "provider" to choice.provider, "model" to choice.model, "reasoningEffort" to choice.effort)
    }

    private fun act(action: suspend (Hub) -> Unit) {
        viewModelScope.launch { attempt(action) }
    }

    fun choose(thread: String, choice: Choice) = act { choose(it, thread, choice) }
    fun stop(thread: String) = act { it.request("session/cancel", "sessionId" to thread) }
    fun rename(thread: String, title: String) = act {
        it.request("session/rename", "sessionId" to thread, "title" to title)
        threads[thread]?.let { known -> threads[thread] = known.copy(title = title) }
    }
    fun setPinned(thread: String, isPinned: Boolean) = act { it.request(if (isPinned) "workspace/pinSession" else "workspace/unpinSession", "sessionId" to thread) }
    fun archive(thread: String) = act { it.request("workspace/archiveSession", "sessionId" to thread) }
    fun unqueue(thread: String, item: String) = act { it.request("session/updateQueue", "sessionId" to thread, "itemId" to item, "action" to json("kind" to "remove")) }
    /** Into the turn that runs. Where none does, the queue waits because the last one was stopped, and goes on from its start. */
    fun sendNow(thread: String, item: String, isRunning: Boolean) = act {
        if (isRunning) it.request("session/updateQueue", "sessionId" to thread, "itemId" to item, "action" to json("kind" to "steer")) else it.request("session/resumeQueue", "sessionId" to thread)
    }

    fun approve(ask: Ask.Approval, isAllowed: Boolean) = settle(ask, json("kind" to "result", "value" to if (isAllowed) "allowed-once" else "rejected"))

    fun answer(ask: Ask.Questions) = settle(ask, json("kind" to "result", "value" to json("answers" to JSONArray(ask.questions.map {
        json("id" to it.id, "selected" to JSONArray(it.chosen), "custom" to it.custom.trim().ifEmpty { null })
    }))))

    fun decline(ask: Ask.Questions) =
        settle(ask, json("kind" to "rejected", "error" to json("name" to "UserQuestionError", "message" to "The user declined to answer", "code" to "ASK_CANCELLED")))

    private fun settle(ask: Ask, outcome: JSONObject) {
        val place = asks.indexOf(ask)
        if (place < 0) return
        asks.removeAt(place)
        val asker = client
        viewModelScope.launch {
            val answered = attempt { it.call("\$events/result", "clientId" to asker, "eventId" to ask.id, "outcome" to outcome) ?: true }
            if (answered != null) return@launch
            // Still open, with what was typed. After a new connection, the Mac tells it again itself.
            val now = asks.indexOf(ask)
            if (now >= 0) asks[now] = ask else if (asker == client) asks.add(place.coerceAtMost(asks.size), ask) else former += ask
        }
    }

    /** Finds threads by what is in them. */
    fun search(query: String): Flow<List<Found>> = channelFlow {
        val found = LinkedHashMap<String, Found>()
        mux.value?.stream("session/searchStream", "request" to json("query" to query))?.collect { frame ->
            for (item in frame.optJSONArray("items").objects()) {
                val id = item.getString("sessionId")
                val marks = item.optJSONArray("highlights").objects().map { it.optInt("start") until it.optInt("end") }
                found.getOrPut(id) { Found(id, item.text("title"), item.optString("snippet"), marks) }
            }
            send(found.values.toList())
        }
    }

    override fun onCleared() {
        hub?.close()
    }

    private companion object {
        /** How many messages are loaded at once. */
        const val PAGE = 60
        /** How many attachments a message can have. They are in memory together while it is sent. */
        const val MOST = 10
        const val STRANGE = "Your Mac sent something that this app does not understand. It may need an update."
    }
}

data class Found(val thread: String, val title: String?, val snippet: String, val marks: List<IntRange>)

internal fun askOf(frame: JSONObject): Ask? {
    val id = frame.optString("eventId")
    val thread = frame.optString("agentId")
    val request = frame.optJSONObject("request") ?: return null
    return when (frame.optString("event")) {
        "approval/request" -> Ask.Approval(
            id, thread, request.optString("toolName"), request.optString("callId"),
            request.optJSONObject("displayReason")?.text("en") ?: request.text("reason").orEmpty(),
        )
        "user-questions/request" -> Ask.Questions(id, thread, request.optJSONArray("questions").objects().map { question ->
            Question(
                question.getString("id"), question.text("header"), question.optString("question"), question.text("detail"),
                question.optJSONArray("options").objects().map { it.optString("label") to it.text("description") },
                question.optBoolean("multiSelect"), question.optJSONObject("intent")?.optString("kind") == "plan-review",
                question.optJSONObject("intent")?.optString("kind") == "approval",
            )
        })
        else -> null
    }
}
