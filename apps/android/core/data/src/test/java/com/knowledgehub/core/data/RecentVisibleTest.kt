package com.knowledgehub.core.data

import org.junit.Assert.assertEquals
import org.junit.Test

class RecentVisibleTest {
    private val now = 1_800_000_000_000L

    private fun recent(id: String, ageMs: Long) = RecentPagesStore.Recent(id, "s", id, "note", now - ageMs)

    @Test
    fun keepsOnlyLastWeek() {
        val items = listOf(recent("now", 0), recent("sixDays", 6 * DAY), recent("eightDays", 8 * DAY))
        assertEquals(listOf("now", "sixDays"), visibleRecent(items, now).map { it.id })
    }

    @Test
    fun capsAtTwenty() {
        val items = (1..25).map { recent("p$it", it.toLong()) }
        val out = visibleRecent(items, now)
        assertEquals(20, out.size)
        assertEquals("p1", out.first().id)
        assertEquals("p20", out.last().id)
    }

    @Test
    fun exactlyOneWeekIsKept() {
        val items = listOf(recent("edge", 7 * DAY), recent("justOver", 7 * DAY + 1))
        assertEquals(listOf("edge"), visibleRecent(items, now).map { it.id })
    }

    @Test
    fun dropsDeletedPages() {
        val items = listOf(recent("alive", 0), recent("deleted", 1_000))
        assertEquals(listOf("alive"), withoutIds(items, setOf("deleted")).map { it.id })
    }

    @Test
    fun withoutIdsKeepsOrderAndAllWhenNoMatch() {
        val items = listOf(recent("a", 0), recent("b", 1_000), recent("c", 2_000))
        assertEquals(listOf("a", "b", "c"), withoutIds(items, setOf("x")).map { it.id })
        assertEquals(emptyList<String>(), withoutIds(items, setOf("a", "b", "c")).map { it.id })
    }

    private companion object {
        const val DAY = 24L * 60 * 60 * 1000
    }
}
