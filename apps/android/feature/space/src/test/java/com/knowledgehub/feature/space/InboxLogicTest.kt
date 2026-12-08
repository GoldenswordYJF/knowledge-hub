package com.knowledgehub.feature.space

import com.knowledgehub.core.model.PageSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate

class InboxLogicTest {

    @Test
    fun `single url only when whole text is one link`() {
        assertTrue(InboxLogic.isSingleUrl("https://example.com/a?b=1"))
        assertTrue(InboxLogic.isSingleUrl("  http://example.com  "))
        assertFalse(InboxLogic.isSingleUrl("看看这个 https://example.com"))
        assertFalse(InboxLogic.isSingleUrl("https://a.com\nhttps://b.com"))
        assertFalse(InboxLogic.isSingleUrl("ftp://example.com"))
        assertFalse(InboxLogic.isSingleUrl("   "))
    }

    @Test
    fun `trailing chinese punctuation is trimmed for url capture`() {
        assertEquals("https://example.com/a", InboxLogic.cleanUrl("  https://example.com/a。  "))
        assertTrue(InboxLogic.isSingleUrl("https://example.com/a。"))
        assertEquals("https://example.com/a", InboxLogic.cleanUrl("https://example.com/a）"))
        assertEquals("https://example.com/a_(b)", InboxLogic.cleanUrl("https://example.com/a_(b)"))
    }

    @Test
    fun `note title takes first non-blank line capped at 60`() {
        assertEquals("第一行", InboxLogic.noteTitle("\n  第一行  \n第二行", "备用"))
        assertEquals("备用", InboxLogic.noteTitle("   \n ", "备用"))
        assertEquals(60, InboxLogic.noteTitle("x".repeat(100), "备用").length)
    }

    @Test
    fun `filter maps page type and mime`() {
        assertEquals(InboxFilter.NOTE, InboxLogic.filterOf(page(type = "note")))
        assertEquals(InboxFilter.WEB, InboxLogic.filterOf(page(type = "webclip")))
        assertEquals(InboxFilter.IMAGE, InboxLogic.filterOf(page(type = "file", mime = "image/jpeg")))
        assertEquals(InboxFilter.FILE, InboxLogic.filterOf(page(type = "file", mime = "application/pdf")))
        assertTrue(InboxLogic.matches(page(type = "file", mime = "image/png"), InboxFilter.ALL))
        assertFalse(InboxLogic.matches(page(type = "file", mime = "image/png"), InboxFilter.FILE))
    }

    @Test
    fun `link note title strips scheme and query`() {
        assertEquals("example.com/a/b", InboxLogic.linkNoteTitle("https://example.com/a/b?q=1#x"))
        assertEquals("http://bad url", InboxLogic.linkNoteTitle("http://bad url"))
    }

    @Test
    fun `day label uses today and yesterday`() {
        val today = LocalDate.of(2026, 12, 4)
        assertEquals("今天", InboxLogic.dayLabel(today, today))
        assertEquals("昨天", InboxLogic.dayLabel(today.minusDays(1), today))
        assertEquals("2026年11月30日", InboxLogic.dayLabel(LocalDate.of(2026, 11, 30), today))
        assertEquals(today, InboxLogic.localDate("2026-12-04T09:30:00.000Z"))
    }

    @Test
    fun `recording and photo names carry extension and timestamp`() {
        val now = java.time.LocalDateTime.of(2026, 12, 4, 10, 15, 30)
        assertEquals("随手贴录音 2026-12-04 10-15-30.m4a", InboxLogic.recordingName(now))
        assertEquals("随手贴照片 2026-12-04 10-15-30.jpg", InboxLogic.photoName(now))
    }

    @Test
    fun `instant handles offsets and bad input`() {
        assertEquals(
            java.time.Instant.parse("2026-12-04T09:30:00Z"),
            InboxLogic.instantOf("2026-12-04T09:30:00.000Z"),
        )
        assertEquals(
            java.time.Instant.parse("2026-12-04T01:30:00Z"),
            InboxLogic.instantOf("2026-12-04T09:30:00+08:00"),
        )
        assertEquals(java.time.Instant.EPOCH, InboxLogic.instantOf(null))
        assertEquals(java.time.Instant.EPOCH, InboxLogic.instantOf("garbage"))
    }

    @Test
    fun `timeline merges pending rows in ascending chat order`() {
        val server = page("note")
        val newer = InboxEntry(
            page = page("note").copy(id = "outbox:1", createdAt = "2026-12-04T10:30:00.000Z"),
            outboxId = "1",
            outboxState = "PENDING",
        )
        val failed = InboxEntry(
            page = page("note").copy(id = "outbox:2", createdAt = "2026-12-04T08:30:00.000Z"),
            outboxId = "2",
            outboxState = "FAILED",
            outboxError = "boom",
        )
        val state = InboxUiState(loading = false, items = listOf(server), pending = listOf(newer, failed))
        assertEquals(listOf("outbox:2", "p", "outbox:1"), state.entries().map { it.page.id })
        assertEquals(1, state.pendingCount)
        assertEquals(1, state.failedCount)
        assertEquals(listOf("outbox:1"), state.filtered().map { it.page.id }.takeLast(1))
    }

    @Test
    fun `delete targets split local queue from server pages`() {
        val (outboxIds, serverIds) = InboxLogic.splitDeleteTargets(
            listOf("outbox:abc", "p1", "outbox:def", "p2"),
        )
        assertEquals(listOf("abc", "def"), outboxIds)
        assertEquals(listOf("p1", "p2"), serverIds)
        val (emptyLocal, emptyServer) = InboxLogic.splitDeleteTargets(emptyList())
        assertTrue(emptyLocal.isEmpty())
        assertTrue(emptyServer.isEmpty())
    }

    private fun page(type: String, mime: String? = null) = PageSummary(
        id = "p",
        spaceId = "s",
        parentId = null,
        type = type,
        title = "t",
        status = null,
        filename = null,
        mime = mime,
        position = 0,
        createdAt = "2026-12-04T09:30:00.000Z",
        updatedAt = null,
    )
}
