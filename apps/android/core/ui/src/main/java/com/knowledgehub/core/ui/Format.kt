package com.knowledgehub.core.ui

import java.time.OffsetDateTime
import java.time.format.DateTimeFormatter

fun relativeTime(iso: String?, now: Long = System.currentTimeMillis()): String {
    if (iso.isNullOrBlank()) return ""
    val parsed = runCatching { OffsetDateTime.parse(iso) }.getOrNull() ?: return iso
    val diff = now - parsed.toInstant().toEpochMilli()
    if (diff < 0) return DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm").format(parsed)
    val minutes = diff / 60_000
    return when {
        minutes < 1 -> "刚刚"
        minutes < 60 -> "$minutes 分钟前"
        minutes < 24 * 60 -> "${minutes / 60} 小时前"
        minutes < 7 * 24 * 60 -> "${minutes / (24 * 60)} 天前"
        else -> DateTimeFormatter.ofPattern("yyyy-MM-dd").format(parsed)
    }
}

fun pageTypeLabel(type: String): String = when {
    type.startsWith("note") -> "笔记"
    type.startsWith("webclip") -> "剪藏"
    type.startsWith("file") -> "文件"
    else -> type
}

// 与 apps/web/src/categories.ts 的 categoryOf 保持同一口径（扩展名 → MIME → 类型兜底）
private val EXT_CATEGORY: Map<String, String> = buildMap {
    fun register(label: String, exts: String) {
        exts.split(' ').forEach { put(it, label) }
    }
    register("Markdown", "md markdown mdx mdown")
    register("普通文本", "txt text log csv tsv")
    register("办公文档", "doc docx ppt pptx xls xlsx xlsm odt ods odp rtf pdf pages key numbers wps et dps")
    register(
        "代码",
        "c h cpp cc cxx hpp hh hxx c# cs java py pyw js jsx ts tsx mjs cjs go rs rb php swift kt kts " +
            "scala sh bash zsh bat cmd ps1 sql html htm css scss sass less vue svelte lua r pl m mm asm s " +
            "json jsonc yaml yml toml ini cfg conf xml gradle cmake mk",
    )
    register("图片", "bmp jpg jpeg png gif webp svg ico avif tif tiff heic heif")
    register("音频", "wav mp3 m4a aac flac ogg opus webm amr m4b")
    register("三维模型", "ply stl step stp 3ds dxf dwg obj fbx gltf glb 3mf dae blend skp iges igs")
    register("可执行程序", "exe dll msi so dylib bin com scr sys jar war")
    register("安卓程序 APK", "apk aab xapk apks")
}

private val MIME_CATEGORY: List<Pair<Regex, String>> = listOf(
    Regex("^audio/", RegexOption.IGNORE_CASE) to "音频",
    Regex("^image/", RegexOption.IGNORE_CASE) to "图片",
    Regex("^text/markdown$", RegexOption.IGNORE_CASE) to "Markdown",
    Regex("pdf", RegexOption.IGNORE_CASE) to "办公文档",
    Regex("wordprocessingml|presentationml|spreadsheetml|msword|ms-powerpoint|ms-excel|opendocument", RegexOption.IGNORE_CASE) to "办公文档",
    Regex("android\\.package-archive", RegexOption.IGNORE_CASE) to "安卓程序 APK",
    Regex("^model/", RegexOption.IGNORE_CASE) to "三维模型",
    Regex("x-msdownload|x-msdos-program|portable-executable|x-elf|x-mach-binary", RegexOption.IGNORE_CASE) to "可执行程序",
    Regex("^text/|json|xml|yaml", RegexOption.IGNORE_CASE) to "普通文本",
)

fun fileExt(name: String): String =
    Regex("\\.([A-Za-z0-9]{1,10})$").find(name.trim())?.groupValues?.get(1)?.lowercase() ?: ""

fun pageCategoryLabel(type: String, title: String, filename: String?, mime: String?): String {
    if (type == "folder") return "文件夹"
    if (type.startsWith("webclip")) return "网页剪藏"
    val name = filename?.takeIf { it.isNotBlank() } ?: title
    EXT_CATEGORY[fileExt(name)]?.let { return it }
    val mimeValue = mime.orEmpty()
    MIME_CATEGORY.firstOrNull { it.first.containsMatchIn(mimeValue) }?.let { return it.second }
    if (type.startsWith("note")) return "Markdown"
    return "其他"
}

/** 分类展示顺序，与 apps/web/src/categories.ts 的 CATEGORIES 同序。 */
val PAGE_CATEGORY_ORDER: List<String> = listOf(
    "普通文本", "Markdown", "网页剪藏", "办公文档", "代码", "图片", "音频", "三维模型",
    "可执行程序", "安卓程序 APK", "其他",
)

fun jobStatusLabel(status: String): String = when (status) {
    "queued" -> "排队中"
    "fetching" -> "抓取中"
    "parsing" -> "解析中"
    "chunking" -> "分块中"
    "indexing" -> "索引中"
    "ready" -> "已完成"
    "failed" -> "失败"
    "paused" -> "已暂停"
    "cancelled" -> "已取消"
    else -> status
}

fun jobKindLabel(kind: String?): String = when (kind) {
    "crawl" -> "网页剪藏"
    "parse" -> "文件解析"
    "index" -> "索引重建"
    "backup" -> "备份"
    null, "" -> "任务"
    else -> kind
}

fun jobActive(status: String): Boolean = status in setOf(
    "queued", "fetching", "parsing", "chunking", "indexing",
)

