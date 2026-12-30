package com.kozu.dshremote

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TalkTest {
    private var seq = 0
    private fun event(type: String, data: String) = """{"type":"event","event":{"type":"$type","seq":${seq++},"data":$data}}"""
    private fun said(text: String, kind: String = "user") =
        event("user/message", """{"content":[{"type":"text","text":"$text"},{"type":"file","attachment":{"attachmentId":"f","name":"a.txt"}}],"source":{"kind":"$kind"}}""")
    private fun called(id: String) = event("tool/call", """{"callId":"$id","name":"bash","arguments":"{\"command\":\"rm $id\",\"timeout\":5}"}""")
    private fun snapshot(vararg events: String, more: Boolean = false) =
        JSONObject("""{"type":"snapshot","hasMore":$more,"records":[${events.joinToString(",")}],"projections":{"values":{"title":null,"modelSelection":{"next":null,"lastUsed":{"provider":"p","model":"m"}},"inbox":{"next-turn":[]}}}}""")

    @Test
    fun aThreadIsToldInOrder() {
        val talk = Talk("s")
        talk.accept(snapshot(
            event("turn/start", """{"turn":1}"""), said("Hi"), said("note", "agent-instructions"), called("a"), called("b"),
            event("tool/result", """{"message":{"toolCallId":"a","isError":true,"content":[{"type":"text","text":"no"}]}}"""),
            event("assistant/message", """{"message":{"content":[{"type":"reasoning","text":"hm"},{"type":"text","text":"Done"},{"type":"text","text":" "}]}}"""),
        ))
        val (hi, work, thought, answer) = talk.items
        assertEquals(listOf("a.txt"), (hi as Item.Said).files)
        assertEquals("Hi", hi.text)
        assertEquals(listOf("no" to true, null to false), (work as Item.Work).tools.map { it.output to it.isFailed })
        assertEquals("rm b\ntimeout: 5", talk.tool("b")!!.input)
        assertEquals("hm", (thought as Item.Thought).text)
        assertEquals("Done", (answer as Item.Answer).text)
        assertEquals(4, talk.items.size)
        assertNull(talk.title)
        assertEquals("m", talk.model!!.model)
        assertTrue(talk.isRunning)
        talk.accept(JSONObject(event("turn/end", """{"turn":1,"reason":{"kind":"aborted"}}""")))
        assertEquals("Stopped", (talk.items.last() as Item.Note).text)
        assertFalse(talk.isRunning)
        assertEquals(1, talk.lastTurn)
    }

    @Test
    fun whatIsBeingWrittenGivesWayToTheMessage() {
        val talk = Talk("s")
        talk.accept(JSONObject("""{"type":"snapshot","records":[],"assistantStream":{"activeAttempt":{"stream":[{"type":"text-chunks","index":1,"texts":["Hel","lo"]}]}}}"""))
        talk.accept(JSONObject("""{"type":"assistant-stream","frame":{"type":"chunk","chunk":{"type":"text-delta","index":1,"text":" you"}}}"""))
        assertEquals(listOf(Item.Answer("live-1", "Hello you")), talk.live)
        talk.accept(JSONObject(event("assistant/message", """{"message":{"content":[{"type":"text","text":"Hello you"}]}}""")))
        assertEquals(emptyList<Item>(), talk.live)
        assertEquals(1, talk.items.size)
    }

    @Test
    fun messagesWaitInLine() {
        val talk = Talk("s")
        talk.accept(snapshot())
        fun splice(data: String) = talk.accept(JSONObject(event("agent/inbox/spliced", """{"target":"next-turn",$data}""")))
        splice(""""start":0,"inserted":[{"id":"1","content":[{"type":"text","text":"one"}]},{"id":"2","content":[]}]""")
        splice(""""start":0,"removedCount":1,"inserted":[]""")
        assertEquals(listOf("2"), talk.queue.map { it.id })
    }

    @Test
    fun aNewSnapshotKeepsWhatWasLoadedUnlessSomethingIsMissing() {
        val talk = Talk("s")
        val (one, two, three) = List(3) { said("$it") }
        talk.accept(snapshot(two, more = true))
        assertTrue(talk.hasEarlier)
        talk.prepend(JSONObject("""{"records":[$one],"hasMore":false}"""))
        talk.accept(snapshot(three, more = true))
        assertEquals(3, talk.items.size)
        assertFalse(talk.hasEarlier)
        seq = 9
        talk.accept(snapshot(said("later"), more = true))
        assertEquals(1, talk.items.size)
        assertTrue(talk.hasEarlier)
    }

    @Test
    fun aTurnThatBeganBeforeWhatWasSentStillRuns() {
        assertTrue(Talk("s").apply { accept(snapshot(said("Go on"), more = true)) }.isRunning)
        assertFalse(Talk("s").apply { accept(snapshot(said("Hi"))) }.isRunning)
    }
}
