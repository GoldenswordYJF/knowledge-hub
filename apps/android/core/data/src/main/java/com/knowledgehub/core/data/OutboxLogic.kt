package com.knowledgehub.core.data

import java.net.URI
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId

/** 随手贴离线暂存的纯规则：错误分类、时间与标题映射，便于单测。 */
object OutboxLogic {
    const val KIND_TEXT = "TEXT"
    const val KIND_URL = "URL"
    const val KIND_FILE = "FILE"

    const val STATE_PENDING = "PENDING"
    const val STATE_SENDING = "SENDING"
    const val STATE_FAILED = "FAILED"

    /** 传输类失败：保持待传，稍后自动重试。 */
    fun isRetryable(code: String?, httpStatus: Int): Boolean =
        code == "NETWORK" ||
            code == "WIFI_REQUIRED" ||
            httpStatus == 0 ||
            httpStatus == 408 ||
            httpStatus == 429 ||
            httpStatus >= 500

    /** 会话失效：保持待传并停止本轮，等刷新令牌后下次再试。 */
    fun isAuthLost(httpStatus: Int): Boolean = httpStatus == 401 || httpStatus == 403

    /** 客户端强制升级：保持待传并停止本轮，升级后再试。 */
    fun isGateBlocked(code: String?): Boolean = code == "APP_UPDATE_REQUIRED"

    fun isoOf(epochMs: Long): String =
        OffsetDateTime.ofInstant(Instant.ofEpochMilli(epochMs), ZoneId.systemDefault()).toString()

    fun noteTitle(text: String, fallback: String): String {
        val first = text.lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() } ?: return fallback
        return first.take(60)
    }

    fun linkNoteTitle(url: String): String {
        val parsed = runCatching { URI(url) }.getOrNull()
        val label = (parsed?.host.orEmpty() + parsed?.rawPath.orEmpty()).trimEnd('/')
        return (label.ifBlank { url }).take(60)
    }

    fun linkNoteMarkdown(url: String): String =
        "原文链接：<$url>\n\n> 该站点不在抓取白名单，仅保存链接。"

    fun sanitizeFileName(name: String): String =
        name.trim().replace(Regex("[\\\\/:*?\"<>|\\s]+"), "_").take(80).ifBlank { "file" }
}
