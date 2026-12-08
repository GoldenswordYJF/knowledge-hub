package com.knowledgehub.core.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.OffsetDateTime
import java.time.Instant

class OutboxLogicTest {

    @Test
    fun `transport failures stay retryable`() {
        assertTrue(OutboxLogic.isRetryable("NETWORK", 0))
        assertTrue(OutboxLogic.isRetryable("WIFI_REQUIRED", 0))
        assertTrue(OutboxLogic.isRetryable(null, 408))
        assertTrue(OutboxLogic.isRetryable(null, 429))
        assertTrue(OutboxLogic.isRetryable(null, 503))
        assertFalse(OutboxLogic.isRetryable(null, 400))
        assertFalse(OutboxLogic.isRetryable(null, 403))
    }

    @Test
    fun `auth lost and client gate are detected`() {
        assertTrue(OutboxLogic.isAuthLost(401))
        assertTrue(OutboxLogic.isAuthLost(403))
        assertFalse(OutboxLogic.isAuthLost(500))
        assertTrue(OutboxLogic.isGateBlocked("APP_UPDATE_REQUIRED"))
        assertFalse(OutboxLogic.isGateBlocked("NETWORK"))
    }

    @Test
    fun `iso time keeps instant`() {
        val iso = OutboxLogic.isoOf(0L)
        assertEquals(Instant.EPOCH, OffsetDateTime.parse(iso).toInstant())
        val now = System.currentTimeMillis()
        assertEquals(now, OffsetDateTime.parse(OutboxLogic.isoOf(now)).toInstant().toEpochMilli())
    }

    @Test
    fun `titles and file names are safe`() {
        assertEquals("第一行", OutboxLogic.noteTitle("\n 第一行 \n第二行", "备用"))
        assertEquals("备用", OutboxLogic.noteTitle("  \n", "备用"))
        assertEquals("example.com/a", OutboxLogic.linkNoteTitle("https://example.com/a?q=1#frag"))
        assertTrue(OutboxLogic.linkNoteMarkdown("https://a.cn").contains("<https://a.cn>"))
        assertEquals("a_b_c.pdf", OutboxLogic.sanitizeFileName("a/b c.pdf"))
        assertEquals("file", OutboxLogic.sanitizeFileName("   "))
        assertEquals(80, OutboxLogic.sanitizeFileName("x".repeat(200)).length)
    }
}
