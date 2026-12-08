package com.knowledgehub.feature.space

import com.knowledgehub.core.model.PageSummary
import java.net.URI
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

enum class InboxFilter(val label: String) {
    ALL("全部"),
    NOTE("便签"),
    WEB("网页"),
    IMAGE("图片"),
    FILE("文件"),
}

/** 随手贴的纯规则：URL 判定、标题、类型筛选与按天分组，便于单测。 */
object InboxLogic {
    /** 待传条目的页面 id 前缀，删除时据此区分本地队列与服务端页面。 */
    const val OUTBOX_PREFIX = "outbox:"

    private val SINGLE_URL = Regex("^https?://\\S+$", RegexOption.IGNORE_CASE)
    private val TRAILING_PUNCT = Regex("[。，、；：！？）】》」』“”‘’]+$")
    private val DAY = DateTimeFormatter.ofPattern("yyyy年M月d日", Locale.CHINA)
    private val TIME = DateTimeFormatter.ofPattern("HH:mm", Locale.CHINA)
    private val FILE_TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd HH-mm-ss", Locale.CHINA)

    /** 去掉句末中文标点，避免整段链接被标点带坏。 */
    fun cleanUrl(text: String): String = TRAILING_PUNCT.replace(text.trim(), "")

    fun isSingleUrl(text: String): Boolean {
        val cleaned = cleanUrl(text)
        return cleaned.isNotEmpty() && !cleaned.contains('\n') && SINGLE_URL.matches(cleaned)
    }

    fun noteTitle(text: String, fallback: String): String {
        val first = text.lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() } ?: return fallback
        return first.take(60)
    }

    fun filterOf(page: PageSummary): InboxFilter = when {
        page.type.startsWith("webclip") -> InboxFilter.WEB
        page.type.startsWith("file") && page.mime?.startsWith("image/", ignoreCase = true) == true -> InboxFilter.IMAGE
        page.type.startsWith("file") -> InboxFilter.FILE
        else -> InboxFilter.NOTE
    }

    fun matches(page: PageSummary, filter: InboxFilter): Boolean =
        filter == InboxFilter.ALL || filterOf(page) == filter

    fun isWhitelistRejection(code: String?): Boolean = code == "CRAWL_HOST_NOT_ALLOWED"

    fun linkNoteTitle(url: String): String {
        val parsed = runCatching { URI(url) }.getOrNull()
        val label = (parsed?.host.orEmpty() + parsed?.rawPath.orEmpty()).trimEnd('/')
        return (label.ifBlank { url }).take(60)
    }

    fun linkNoteMarkdown(url: String): String =
        "原文链接：<$url>\n\n> 该站点不在抓取白名单，仅保存链接。"

    private fun zoned(iso: String?) =
        iso?.let { runCatching { OffsetDateTime.parse(it).atZoneSameInstant(ZoneId.systemDefault()) }.getOrNull() }

    fun instantOf(iso: String?): Instant = zoned(iso)?.toInstant() ?: Instant.EPOCH

    fun localDate(iso: String?): LocalDate? = zoned(iso)?.toLocalDate()

    fun dayLabel(date: LocalDate, today: LocalDate = LocalDate.now()): String = when (date) {
        today -> "今天"
        today.minusDays(1) -> "昨天"
        else -> DAY.format(date)
    }

    fun timeLabel(iso: String?): String = zoned(iso)?.format(TIME).orEmpty()

    fun displayTitle(page: PageSummary): String =
        page.title.takeIf { it.isNotBlank() } ?: page.filename?.takeIf { it.isNotBlank() } ?: "未命名"

    /** 删除目标拆分：待传条目返回 outbox 队列 id，其余返回服务端页面 id。 */
    fun splitDeleteTargets(pageIds: Collection<String>): Pair<List<String>, List<String>> {
        val (local, server) = pageIds.partition { it.startsWith(OUTBOX_PREFIX) }
        return local.map { it.removePrefix(OUTBOX_PREFIX) } to server
    }

    /** 录音/拍照文件名即页面标题，HTTP 头按 UTF-8 传输（服务端 defParamCharset=utf8）。 */
    fun recordingName(now: LocalDateTime): String = "随手贴录音 ${FILE_TIME.format(now)}.m4a"

    fun photoName(now: LocalDateTime): String = "随手贴照片 ${FILE_TIME.format(now)}.jpg"
}
