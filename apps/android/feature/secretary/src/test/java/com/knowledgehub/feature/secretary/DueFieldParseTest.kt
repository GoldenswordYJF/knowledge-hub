package com.knowledgehub.feature.secretary

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.LocalDateTime

class DueFieldParseTest {
    @Test
    fun blankMeansNoDue() {
        assertNull(parseDueEditorValue(""))
        assertNull(parseDueEditorValue("   "))
    }

    @Test
    fun datetimeIsParsedAsIs() {
        assertEquals(LocalDateTime.of(2026, 12, 15, 9, 0), parseDueEditorValue("2026-12-15T09:00"))
        assertEquals(LocalDateTime.of(2026, 12, 15, 18, 30), parseDueEditorValue("2026-12-15T18:30"))
    }

    @Test
    fun dateOnlyDefaultsToNine() {
        assertEquals(LocalDateTime.of(2026, 12, 15, 9, 0), parseDueEditorValue("2026-12-15"))
    }

    @Test
    fun invalidTextIsRejected() {
        assertNull(parseDueEditorValue("下周一"))
        assertNull(parseDueEditorValue("2026/12/15"))
        assertNull(parseDueEditorValue("2026-12-15 09:00"))
    }
}
