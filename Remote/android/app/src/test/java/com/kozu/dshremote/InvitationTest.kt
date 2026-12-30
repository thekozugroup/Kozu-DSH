package com.kozu.dshremote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.util.Base64

class InvitationTest {
    private fun code(json: String) = "dshp1-" + Base64.getUrlEncoder().withoutPadding().encodeToString(json.toByteArray())

    @Test
    fun onlyACodeOfTheMacIsRead() {
        val print = "ab".repeat(32)
        assertEquals(Invitation("100.64.0.1:47801", print, "s"), Invitation.parse(" ${code("""{"a":["100.64.0.1:47801"],"f":"$print","s":"s"}""")}\n"))
        for (wrong in listOf("", "https://example.com", "dshp1-", "dshp1-abc", code("{}"), code("""{"a":["evil.example/x"],"f":"$print","s":"s"}"""), code("""{"a":["1.2.3.4:5"],"f":"ab","s":"s"}"""))) {
            assertNull(wrong, Invitation.parse(wrong))
        }
    }
}
