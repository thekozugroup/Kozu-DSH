package com.kozu.dshremote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class DraftTest {
    @Test
    fun `only the same message is sent again with the same id`() {
        val draft = Draft().apply { add("A") }
        val first = draft.request()
        assertEquals(first, draft.request())
        draft.add("B")
        assertNotEquals("DSH would drop a changed message", first, draft.request())
        draft.clear()
        draft.add("A")
        assertNotEquals("the same words, meant a second time", first, draft.request())
    }
}
