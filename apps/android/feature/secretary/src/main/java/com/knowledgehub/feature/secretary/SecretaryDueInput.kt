package com.knowledgehub.feature.secretary

import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * 列表快速捕捉的截止时间转换：编辑器里保持本地写法，提交时换成带偏移的 ISO 字符串。
 *
 * 后端批量接口（secretary-ai.service.ts bulk）按 DEFAULT_TZ（Asia/Shanghai）解释无偏移输入，
 * 非上海时区的设备直接发裸本地时间会被整体平移，所以这里显式带上设备时区的偏移。
 */
internal object SecretaryDueInput {
    private val DATE_ONLY = Regex("""^\d{4}-\d{2}-\d{2}$""")
    private val LOCAL_MINUTE = Regex("""^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$""")
    private const val DATE_ONLY_HOUR = 9 // 与后端 date-only 语义一致：本地 09:00
    // 显式指定到分钟：ISO_OFFSET_DATE_TIME 在 Android 与桌面 JVM 上对「秒为 0」的省略行为不一致
    private val OUTPUT = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mmXXX")

    fun toOffsetIso(raw: String?, zone: ZoneId = ZoneId.systemDefault()): String? {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return null
        if (DATE_ONLY.matches(text)) {
            return runCatching {
                LocalDate.parse(text, DateTimeFormatter.ISO_LOCAL_DATE)
                    .atTime(LocalTime.of(DATE_ONLY_HOUR, 0))
                    .atZone(zone)
                    .toOffsetDateTime()
                    .format(OUTPUT)
            }.getOrNull() ?: text // 非法日历日期原样送给后端，由它回 400
        }
        val m = LOCAL_MINUTE.matchEntire(text) ?: return text
        return runCatching {
            LocalDateTime.of(
                m.groupValues[1].toInt(),
                m.groupValues[2].toInt(),
                m.groupValues[3].toInt(),
                m.groupValues[4].toInt(),
                m.groupValues[5].toInt(),
            ).atZone(zone).toOffsetDateTime().format(OUTPUT)
        }.getOrNull() ?: text
    }
}
