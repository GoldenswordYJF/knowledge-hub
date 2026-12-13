package com.knowledgehub.core.markdown

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RichMarkdownTest {

    @Test
    fun detectsDisplayAndExplicitMath() {
        assertTrue(needsRichMarkdown("前文\n$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$\n后文"))
        assertTrue(needsRichMarkdown("行内 \\(a^2+b^2=c^2\\) 结束"))
        assertTrue(needsRichMarkdown("行内 \\[E=mc^2\\]"))
    }

    @Test
    fun detectsInlineTexAndMermaidFence() {
        assertTrue(needsRichMarkdown("能量满足 \$E=mc^2\$ 的规律"))
        assertTrue(needsRichMarkdown("```mermaid\nflowchart LR\n  A --> B\n```"))
        assertTrue(needsRichMarkdown("``` Mermaid\nflowchart LR\n  A --> B\n```"))
    }

    @Test
    fun ignoresCurrencyAndPlainMarkdown() {
        assertFalse(needsRichMarkdown("价格 $5 和 $6 保持原样"))
        assertFalse(needsRichMarkdown("# 标题\n\n- 列表项\n\n普通 **加粗** 与 `code`。"))
    }

    @Test
    fun parsesServerOrigin() {
        assertEquals("http://10.0.0.5:4000", serverOrigin("http://10.0.0.5:4000/api/v1"))
        assertEquals("https://kh.example.com", serverOrigin("https://kh.example.com/api/v1"))
        assertNull(serverOrigin(""))
        assertNull(serverOrigin("ftp://kh.example.com/api/v1"))
    }
}
