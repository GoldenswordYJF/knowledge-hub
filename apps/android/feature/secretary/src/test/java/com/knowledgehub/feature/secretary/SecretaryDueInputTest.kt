package com.knowledgehub.feature.secretary

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.ZoneId

class SecretaryDueInputTest {
    private val zone = ZoneId.of("Asia/Shanghai") // 固定时区，测试不受宿主时区影响

    @Test
    fun blankBecomesNull() {
        assertNull(SecretaryDueInput.toOffsetIso(null, zone))
        assertNull(SecretaryDueInput.toOffsetIso("", zone))
        assertNull(SecretaryDueInput.toOffsetIso("   ", zone))
    }

    @Test
    fun dateOnlyMeansLocalNine() {
        assertEquals("2026-12-15T09:00+08:00", SecretaryDueInput.toOffsetIso("2026-12-15", zone))
    }

    @Test
    fun localMinuteFormsGetOffset() {
        assertEquals("2026-12-15T14:30+08:00", SecretaryDueInput.toOffsetIso("2026-12-15T14:30", zone))
        // 空格写法同样接受
        assertEquals("2026-12-15T14:30+08:00", SecretaryDueInput.toOffsetIso("2026-12-15 14:30", zone))
        // 前后空格被去掉
        assertEquals("2026-12-15T08:05+08:00", SecretaryDueInput.toOffsetIso(" 2026-12-15 08:05 ", zone))
    }

    @Test
    fun offsetFollowsGivenZone() {
        assertEquals("2026-12-15T09:00Z", SecretaryDueInput.toOffsetIso("2026-12-15", ZoneId.of("UTC")))
        assertEquals("2026-12-15T09:00-05:00", SecretaryDueInput.toOffsetIso("2026-12-15", ZoneId.of("America/New_York")))
        assertEquals("2026-12-15T09:00+09:00", SecretaryDueInput.toOffsetIso("2026-12-15", ZoneId.of("Asia/Tokyo")))
    }

    @Test
    fun otherShapesPassThroughUnchanged() {
        assertEquals("2026-12-15T09:00:00+08:00", SecretaryDueInput.toOffsetIso("2026-12-15T09:00:00+08:00", zone))
        assertEquals("2026-12-15T09:00Z", SecretaryDueInput.toOffsetIso("2026-12-15T09:00Z", zone))
        assertEquals("2026-12-15T09:00:30", SecretaryDueInput.toOffsetIso("2026-12-15T09:00:30", zone))
        assertEquals("明天", SecretaryDueInput.toOffsetIso("明天", zone))
        assertEquals("2026-12-15 9:00", SecretaryDueInput.toOffsetIso("2026-12-15 9:00", zone))
    }

    @Test
    fun impossibleCalendarInputPassesThroughForBackend400() {
        assertEquals("2026-02-30", SecretaryDueInput.toOffsetIso("2026-02-30", zone))
        assertEquals("2026-13-01 10:00", SecretaryDueInput.toOffsetIso("2026-13-01 10:00", zone))
    }
}
