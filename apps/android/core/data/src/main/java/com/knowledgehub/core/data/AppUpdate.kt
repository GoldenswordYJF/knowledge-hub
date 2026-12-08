package com.knowledgehub.core.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** `releases/android/latest.json` 的解析结果（仅公开字段）；apkFile 只接受文件名，下载根固定在当前服务器。 */
data class AppUpdate(
    val versionCode: Long,
    val versionName: String,
    val url: String,
    val sha256: String,
    val size: Long,
    val notes: String,
)

@Serializable
private data class UpdateManifest(
    val versionCode: Long = 0,
    val versionName: String = "",
    val apkFile: String = "",
    val sha256: String = "",
    val size: Long = 0,
    val notes: String = "",
)

private val manifestJson = Json { ignoreUnknownKeys = true; isLenient = true }

// 只接受“平铺的 .apk 文件名”：一起挡掉目录、反斜杠、控制字符与超长名。
private val apkNamePattern = Regex("^[0-9A-Za-z][0-9A-Za-z._-]{0,199}\\.apk$", RegexOption.IGNORE_CASE)

/** 服务器地址 → 静态资源所在的源（`scheme://host[:port]`）；地址带路径时只取源。 */
fun originOfServer(serverBase: String): String? {
    val uri = runCatching { java.net.URI(serverBase.trim()) }.getOrNull() ?: return null
    val scheme = uri.scheme?.lowercase()
    val host = uri.host
    if ((scheme != "http" && scheme != "https") || host.isNullOrBlank()) return null
    val port = if (uri.port > 0) ":${uri.port}" else ""
    return "$scheme://$host$port"
}

/**
 * 解析发布清单并判断是否比当前版本新。任何不可信输入（坏 JSON、路径穿越、非 http 源）都返回 null，
 * 调用方按「没有更新」处理，不弹错误。
 */
fun parseUpdateManifest(text: String, origin: String, currentVersionCode: Long): AppUpdate? {
    val manifest = runCatching { manifestJson.decodeFromString<UpdateManifest>(text) }.getOrNull() ?: return null
    if (manifest.versionCode <= currentVersionCode) return null
    val apkFile = manifest.apkFile.trim()
    if (!apkNamePattern.matches(apkFile)) return null
    val base = origin.trimEnd('/')
    if (!base.startsWith("http://") && !base.startsWith("https://")) return null
    return AppUpdate(
        versionCode = manifest.versionCode,
        versionName = manifest.versionName.trim().ifBlank { manifest.versionCode.toString() },
        url = "$base/releases/android/$apkFile",
        sha256 = manifest.sha256.trim().lowercase(),
        size = manifest.size.coerceAtLeast(0),
        notes = manifest.notes.trim(),
    )
}
