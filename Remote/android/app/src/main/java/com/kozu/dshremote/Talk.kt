package com.kozu.dshremote

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import org.json.JSONArray
import org.json.JSONObject
import java.util.TreeMap

/** What a thread shows, from top to bottom. */
sealed interface Item {
    /** Stays the same while the thread grows, so that a list keeps its place. */
    val key: String

    data class Said(override val key: String, val text: String, val pictures: List<Picture>, val files: List<String>) : Item
    data class Answer(override val key: String, val text: String) : Item
    data class Thought(override val key: String, val text: String) : Item

    /** Tool calls that follow each other. */
    data class Work(override val key: String, val tools: List<Tool>) : Item
    data class Note(override val key: String, val text: String, val isProblem: Boolean) : Item
}

/** `reference` is what DSH wants back to hand out the picture itself. */
data class Picture(val id: String, val width: Int, val height: Int, val reference: String)

data class Tool(val id: String, val name: String, val summary: String, val input: String, val output: String?, val isFailed: Boolean)

/** A message that waits for the turn before it to end. */
data class Queued(val id: String, val text: String)

data class Choice(val provider: String, val model: String, val effort: String?)

fun choiceOf(selection: JSONObject?): Choice? =
    selection?.optString("model")?.takeIf { it.isNotEmpty() }?.let { Choice(selection.optString("provider"), it, selection.text("reasoningEffort")) }

/** Null for what is missing, null or empty: `optString` makes "null" of a null. */
fun JSONObject.text(name: String): String? = if (isNull(name)) null else optString(name).ifEmpty { null }

fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }

fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).map { optString(it) }

/** One open thread, as its event stream tells it. */
class Talk(val id: String) {
    var items by mutableStateOf<List<Item>>(emptyList())
        private set
    /** What the model is writing now. */
    var live by mutableStateOf<List<Item>>(emptyList())
        private set
    var queue by mutableStateOf<List<Queued>>(emptyList())
        private set
    var title by mutableStateOf<String?>(null)
        private set
    var model by mutableStateOf<Choice?>(null)
        private set
    var isLoaded by mutableStateOf(false)
        private set
    var hasEarlier by mutableStateOf(false)
        private set
    var isRunning by mutableStateOf(false)
        private set
    /** The last turn that ended, for the unread marks. */
    var lastTurn by mutableStateOf(0)
        private set

    private val events = TreeMap<Long, JSONObject>()
    private val writing = TreeMap<Int, Pair<String, StringBuilder>>()

    val firstSeq: Long? get() = events.keys.firstOrNull()

    /** One frame of `session/follow`. */
    fun accept(frame: JSONObject) {
        when (frame.getString("type")) {
            "snapshot" -> {
                val values = frame.optJSONObject("projections")?.optJSONObject("values")
                val newest = events.keys.lastOrNull()
                val records = frame.getJSONArray("records").objects().map { it.getJSONObject("event") }
                // After a break in the connection, what was loaded before is still right if nothing is missing in between.
                if (newest == null || records.isEmpty() || records.first().getLong("seq") > newest + 1) {
                    events.clear()
                    hasEarlier = frame.optBoolean("hasMore")
                }
                for (event in records) events[event.getLong("seq")] = event
                title = values?.text("title")
                val selection = values?.optJSONObject("modelSelection")
                model = choiceOf(selection?.optJSONObject("next")) ?: choiceOf(selection?.optJSONObject("lastUsed"))
                queue = values?.optJSONObject("inbox")?.optJSONArray("next-turn").objects().map(::queued)
                val turns = events.values.filter { it.getString("type").startsWith("turn/") }
                // In a long turn, its start is further back than what was sent.
                isRunning = turns.lastOrNull()?.let { it.getString("type") == "turn/start" } ?: hasEarlier
                lastTurn = turns.lastOrNull { it.getString("type") == "turn/end" }?.getJSONObject("data")?.optInt("turn") ?: 0
                writing.clear()
                frame.optJSONObject("assistantStream")?.optJSONObject("activeAttempt")?.optJSONArray("stream").objects().forEach(::write)
                live = written()
                items = itemsOf(events.values)
                isLoaded = true
            }
            "event" -> hear(frame.getJSONObject("event"))
            "assistant-stream" -> {
                val piece = frame.getJSONObject("frame")
                when (piece.getString("type")) {
                    "start", "end" -> writing.clear()
                    "chunk" -> write(piece.getJSONObject("chunk"))
                }
                live = written()
            }
        }
    }

    /** What came before, from `session/events`. */
    fun prepend(page: JSONObject) {
        for (record in page.getJSONArray("records").objects()) record.getJSONObject("event").let { events[it.getLong("seq")] = it }
        hasEarlier = page.optBoolean("hasMore")
        items = itemsOf(events.values)
    }

    /** The call that an approval is about. */
    fun tool(callId: String): Tool? = items.filterIsInstance<Item.Work>().flatMap { it.tools }.find { it.id == callId }

    private fun hear(event: JSONObject) {
        events[event.getLong("seq")] = event
        val data = event.optJSONObject("data") ?: return
        when (event.getString("type")) {
            "session/title" -> title = data.text("title")
            "model/selection" -> model = choiceOf(data)
            "turn/start" -> isRunning = true
            "turn/end" -> {
                isRunning = false
                lastTurn = data.optInt("turn")
            }
            "assistant/message" -> {
                writing.clear()
                live = emptyList()
            }
            "agent/inbox/spliced" -> if (data.optString("target") == "next-turn") {
                val next = queue.toMutableList()
                val start = data.optInt("start").coerceIn(0, next.size)
                repeat(data.optInt("removedCount").coerceAtMost(next.size - start)) { next.removeAt(start) }
                next.addAll(start, data.optJSONArray("inserted").objects().map(::queued))
                queue = next
            }
        }
        if (event.getString("type") in SHOWN) items = itemsOf(events.values)
    }

    /** A piece as it arrives, or a run of pieces as a snapshot has them. */
    private fun write(chunk: JSONObject) {
        val kind = when (chunk.optString("type")) {
            "text-delta", "text-chunks" -> "text"
            "reasoning-delta", "reasoning-chunks" -> "reasoning"
            else -> return
        }
        val block = writing.getOrPut(chunk.optInt("index")) { kind to StringBuilder() }.second
        chunk.text("text")?.let { block.append(it) }
        chunk.optJSONArray("texts").strings().forEach { block.append(it) }
    }

    private fun written() = writing.mapNotNull { (index, block) ->
        val (kind, text) = block
        if (text.isBlank()) null else if (kind == "text") Item.Answer("live-$index", text.toString()) else Item.Thought("live-$index", text.toString())
    }

    private fun queued(message: JSONObject) = Queued(message.optString("id"), textOf(message.optJSONArray("content")))
}

private val SHOWN = setOf("user/message", "assistant/message", "tool/call", "tool/result", "turn/end")

private fun textOf(content: JSONArray?) = content.objects().mapNotNull { if (it.optString("type") == "text") it.text("text") else null }.joinToString("\n")

/** Longer texts of a tool are cut: a phone is not where anyone reads a whole log. */
private const val TOOL_TEXT = 6000

private fun cut(text: String) = if (text.length <= TOOL_TEXT) text else "${text.take(TOOL_TEXT)}\n…"

internal fun itemsOf(events: Collection<JSONObject>): List<Item> {
    val items = mutableListOf<Item>()
    /** Where a call is: the place of its [Item.Work], and its place in there. */
    val calls = HashMap<String, Pair<Int, Int>>()
    for (event in events) {
        val seq = event.optLong("seq")
        val data = event.optJSONObject("data") ?: continue
        when (event.optString("type")) {
            // The others are notes of the harness to the model.
            "user/message" -> if (data.optJSONObject("source")?.optString("kind") == "user") {
                val parts = data.optJSONArray("content").objects()
                val pictures = parts.filter { it.optString("type") == "image" }.mapNotNull { it.optJSONObject("attachment") }
                    .map { Picture(it.optString("attachmentId"), it.optInt("width", 1), it.optInt("height", 1), it.toString()) }
                val files = parts.filter { it.optString("type") == "file" }.map { (it.optJSONObject("attachment") ?: it).text("name") ?: "File" }
                items += Item.Said("$seq", textOf(data.optJSONArray("content")), pictures, files)
            }
            "assistant/message" -> data.optJSONObject("message")?.optJSONArray("content").objects().forEachIndexed { index, part ->
                val text = part.text("text")?.trim().orEmpty()
                if (text.isEmpty()) return@forEachIndexed
                when (part.optString("type")) {
                    "text" -> items += Item.Answer("$seq-$index", text)
                    "reasoning" -> items += Item.Thought("$seq-$index", text)
                }
            }
            "tool/call" -> {
                val id = data.optString("callId")
                val tool = Tool(id, data.optString("name"), summaryOf(data.optString("arguments")), inputOf(data.optString("arguments")), null, false)
                val last = items.lastOrNull()
                if (last is Item.Work) items[items.lastIndex] = last.copy(tools = last.tools + tool) else items += Item.Work("$seq", listOf(tool))
                calls[id] = items.lastIndex to (items.last() as Item.Work).tools.lastIndex
            }
            "tool/result" -> {
                val message = data.optJSONObject("message") ?: continue
                val (place, index) = calls[message.optString("toolCallId")] ?: continue
                val work = items[place] as Item.Work
                val tools = work.tools.toMutableList()
                tools[index] = tools[index].copy(output = cut(textOf(message.optJSONArray("content"))), isFailed = message.optBoolean("isError"))
                items[place] = work.copy(tools = tools)
            }
            "turn/end" -> {
                val reason = data.optJSONObject("reason") ?: continue
                val (text, isProblem) = when (reason.optString("kind")) {
                    "completed" -> continue
                    "error" -> (reason.optJSONObject("error")?.text("message") ?: "The model provider reported a problem") to true
                    "aborted" -> "Stopped" to false
                    "interrupted" -> "Interrupted" to false
                    "max-tokens" -> "The answer reached its length limit" to true
                    else -> "The turn ended early" to true
                }
                items += Item.Note("$seq", text, isProblem)
            }
        }
    }
    return items
}

/** What a call is about, in one line. */
private fun summaryOf(arguments: String): String {
    val input = runCatching { JSONObject(arguments) }.getOrNull() ?: return ""
    val told = listOf("description", "command", "path", "file_path", "pattern", "query", "url", "prompt").firstNotNullOfOrNull { input.text(it) }
    return (told ?: input.keys().asSequence().firstNotNullOfOrNull { input.opt(it) as? String }).orEmpty().lineSequence().firstOrNull().orEmpty()
}

/** All of it, however long: whoever approves a call has to see what it does. */
private fun inputOf(arguments: String): String {
    val input = runCatching { JSONObject(arguments) }.getOrNull() ?: return arguments
    return input.keys().asSequence().joinToString("\n") { name -> if (name == "command") input.optString(name) else "$name: ${input.opt(name)}" }
}
