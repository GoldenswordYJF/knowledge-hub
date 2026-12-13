package com.knowledgehub.feature.secretary

import com.knowledgehub.core.network.SecretaryTaskDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.ZoneId
import java.time.ZonedDateTime

class TaskBucketsTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val now = ZonedDateTime.of(2026, 12, 12, 10, 0, 0, 0, zone) // 周六

    private fun task(id: String, due: String?, status: String = "planned") =
        SecretaryTaskDto(id = id, title = id, dueAt = due, status = status)

    @Test
    fun groupsByDueDate() {
        val groups = TaskBuckets.group(
            listOf(
                task("over", "2026-12-11T18:00:00+08:00"),
                task("today", "2026-12-12T23:59:00+08:00"),
                task("week", "2026-12-13T09:00:00+08:00"),
                task("later", "2026-12-21T09:00:00+08:00"),
                task("none", null),
                task("done", null, "done"),
            ),
            now,
        )
        assertEquals(listOf("over", "today", "week", "later", "none", "done"), groups.flatMap { g -> g.items.map { it.id } })
        assertEquals(TaskBucket.Today, groups.first { g -> g.items.any { it.id == "today" } }.bucket)
    }

    @Test
    fun doneTasksGoToDoneBucket() {
        val groups = TaskBuckets.group(listOf(task("x", "2026-12-12T09:00:00+08:00", "cancelled")), now)
        assertEquals(TaskBucket.Done, groups.single().bucket)
    }

    @Test
    fun progressTextCountsChildren() {
        assertEquals("2/3", TaskBuckets.progressText(SecretaryTaskDto(id = "p", title = "p", childDone = 2, childTotal = 3)))
        assertNull(TaskBuckets.progressText(SecretaryTaskDto(id = "q", title = "q")))
    }

    @Test
    fun mondayWeekIncludesSundayButNotNextMonday() {
        val monday = ZonedDateTime.of(2026, 12, 14, 10, 0, 0, 0, zone)
        val groups = TaskBuckets.group(
            listOf(task("sun", "2026-12-20T09:00:00+08:00"), task("nextmon", "2026-12-21T09:00:00+08:00")),
            monday,
        )
        val byId = groups.flatMap { g -> g.items.map { it.id to g.bucket } }.toMap()
        assertEquals(TaskBucket.ThisWeek, byId["sun"])
        assertEquals(TaskBucket.Later, byId["nextmon"])
    }
}
