package com.knowledgehub.feature.secretary

import com.knowledgehub.core.network.SecretaryTaskDto
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZonedDateTime

enum class TaskBucket(val label: String) {
    Overdue("逾期"), Today("今天"), ThisWeek("本周"), Later("以后"), NoDate("无日期"), Done("已完成")
}

data class TaskGroup(val bucket: TaskBucket, val items: List<SecretaryTaskDto>)

object TaskBuckets {
    fun parseDue(raw: String?, zone: ZoneId): ZonedDateTime? =
        raw?.let {
            runCatching { OffsetDateTime.parse(it).atZoneSameInstant(zone) }.getOrNull()
                ?: runCatching { Instant.parse(it).atZone(zone) }.getOrNull()
        }

    fun progressText(task: SecretaryTaskDto): String? =
        if (task.childTotal > 0) "${task.childDone}/${task.childTotal}" else null

    fun group(tasks: List<SecretaryTaskDto>, now: ZonedDateTime): List<TaskGroup> {
        val start = now.toLocalDate().atStartOfDay(now.zone)
        val tomorrow = start.plusDays(1)
        val nextMonday = start.plusDays(8L - start.dayOfWeek.value)
        val buckets = TaskBucket.values().associateWith { mutableListOf<SecretaryTaskDto>() }
        for (task in tasks) {
            val due = parseDue(task.dueAt, now.zone)
            val bucket = when {
                task.status == "done" || task.status == "cancelled" -> TaskBucket.Done
                due == null -> TaskBucket.NoDate
                due.isBefore(start) -> TaskBucket.Overdue
                due.isBefore(tomorrow) -> TaskBucket.Today
                due.isBefore(nextMonday) -> TaskBucket.ThisWeek
                else -> TaskBucket.Later
            }
            buckets.getValue(bucket).add(task)
        }
        return TaskBucket.values().map { TaskGroup(it, buckets.getValue(it).sortedBy { t -> parseDue(t.dueAt, now.zone)?.toInstant() ?: Instant.MAX }) }
            .filter { it.items.isNotEmpty() }
    }
}
