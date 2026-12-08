package com.knowledgehub.core.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class PageCategoryTest {

    private fun label(type: String, title: String, filename: String? = null, mime: String? = null) =
        pageCategoryLabel(type, title, filename, mime)

    @Test
    fun webclipAndFolder() {
        assertEquals("网页剪藏", label("webclip", "任意标题"))
        assertEquals("文件夹", label("folder", "资料"))
    }

    @Test
    fun noteFallsBackToMarkdown() {
        assertEquals("Markdown", label("note", "随手记"))
        assertEquals("Markdown", label("note", "README.md"))
    }

    @Test
    fun extensionWins() {
        assertEquals("办公文档", label("file", "报告", "report.PDF"))
        assertEquals("图片", label("file", "照片", "photo.JPG"))
        assertEquals("代码", label("file", "源文件", "Main.kt"))
        assertEquals("可执行程序", label("file", "工具", "tool.exe"))
        assertEquals("安卓程序 APK", label("file", "安装包", "app.apk"))
        assertEquals("音频", label("file", "录音", "clip.mp3"))
        assertEquals("三维模型", label("file", "模型", "scene.glb"))
    }

    @Test
    fun mimeFallbackWhenNoExtension() {
        assertEquals("普通文本", label("file", "notes", null, "text/plain"))
        assertEquals("图片", label("file", "blob", null, "image/png"))
        assertEquals("办公文档", label("file", "blob", null, "application/pdf"))
    }

    @Test
    fun unknownIsOther() {
        assertEquals("其他", label("file", "blob", "data.xyz", "application/octet-stream"))
        assertEquals("其他", label("mystery", "page"))
    }

    @Test
    fun categoryOrderCoversEveryLabel() {
        val produced = setOf(
            label("webclip", "任意标题"),
            label("note", "随手记"),
            label("file", "文件", "a.txt"),
            label("file", "文件", "a.docx"),
            label("file", "文件", "a.kt"),
            label("file", "文件", "a.png"),
            label("file", "文件", "a.mp3"),
            label("file", "文件", "a.stl"),
            label("file", "文件", "a.exe"),
            label("file", "文件", "a.apk"),
            label("file", "文件", "a.xyz", "application/octet-stream"),
        )
        assertEquals(PAGE_CATEGORY_ORDER.toSet(), produced)
    }
}
