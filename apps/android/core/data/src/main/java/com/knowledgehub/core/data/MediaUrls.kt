package com.knowledgehub.core.data

/** 服务端正文里的对象地址是站点相对路径，渲染前统一补成 API 绝对地址。 */
object MediaUrls {

    fun absolute(apiBase: String, raw: String): String = when {
        raw.startsWith("http://", true) || raw.startsWith("https://", true) -> raw
        raw.startsWith("/") -> apiBase.trimEnd('/') + raw
        else -> raw
    }

    fun rewriteMarkdown(markdown: String, apiBase: String): String =
        Regex("(!\\[[^\\]]*\\]\\()(/[^)\\s]+)").replace(markdown) { m ->
            m.groupValues[1] + apiBase.trimEnd('/') + m.groupValues[2]
        }

    fun rewriteHtml(html: String, apiBase: String): String =
        Regex("(src\\s*=\\s*[\"'])(/[^\"']*)", RegexOption.IGNORE_CASE).replace(html) { m ->
            m.groupValues[1] + apiBase.trimEnd('/') + m.groupValues[2]
        }
}
