package com.knowledgehub.core.markdown

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.text.method.LinkMovementMethod
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import io.noties.markwon.Markwon
import io.noties.markwon.ext.strikethrough.StrikethroughPlugin
import io.noties.markwon.ext.tables.TablePlugin
import io.noties.markwon.image.ImagesPlugin
import okhttp3.OkHttpClient
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.util.concurrent.TimeUnit

private const val RICH_READER_HOST = "khreader.local"

private data class RichMarkdownConfig(
    val markdown: String,
    val dark: Boolean,
    val text: String,
    val muted: String,
    val link: String,
    val codeBg: String,
    val border: String,
    val compact: Boolean,
)

/**
 * 文档含 mermaid 围栏或公式时改用离线 WebView 渲染（markdown-it + KaTeX + Mermaid），
 * 与 Web 阅读区同引擎；普通 Markdown 仍走 Markwon，避免无谓的整页替换。
 */
fun needsRichMarkdown(markdown: String): Boolean {
    if (Regex("```\\s*mermaid\\b", RegexOption.IGNORE_CASE).containsMatchIn(markdown)) return true
    if (markdown.contains("$$")) return true
    if (markdown.contains("\\[") || markdown.contains("\\(")) return true
    val inline = Regex("\\$(?=\\S)([^$\\n]{1,300}?)(?<=\\S)\\$")
    return inline.findAll(markdown).any { match ->
        val body = match.groupValues[1]
        body.any { it == '\\' || it == '^' || it == '_' || it == '{' || it == '}' || it == '=' || it == '<' || it == '>' } ||
            body.any(Char::isLetter) ||
            (body.any(Char::isDigit) && body.any { it == '+' || it == '-' || it == '*' || it == '/' })
    }
}

/** apiBase（…/api/v1）→ viewer 静态资源所在的源；API 前缀不能拼进 viewer 地址。 */
fun serverOrigin(apiBase: String): String? = runCatching {
    val uri = URI(apiBase)
    val scheme = uri.scheme?.lowercase()
    val host = uri.host
    if ((scheme != "http" && scheme != "https") || host.isNullOrBlank()) return null
    val port = if (uri.port > 0) ":${uri.port}" else ""
    "$scheme://$host$port"
}.getOrNull()

/** WebView 里的对象图片需要带上 Bearer，按源拦截后自行请求。 */
fun fetchAuthed(url: String, token: String?): WebResourceResponse? = runCatching {
    val conn = (URL(url).openConnection() as HttpURLConnection).apply {
        connectTimeout = 10_000
        readTimeout = 20_000
        instanceFollowRedirects = true
        token?.let { setRequestProperty("Authorization", "Bearer $it") }
    }
    if (conn.responseCode !in 200..299) {
        conn.disconnect()
        return@runCatching null
    }
    val mime = conn.contentType?.substringBefore(';') ?: "application/octet-stream"
    WebResourceResponse(mime, null, conn.inputStream)
}.getOrNull()

/** Markwon 图片加载走带 Authorization 的 OkHttp。 */
@Composable
private fun rememberAuthedClient(token: String?): OkHttpClient = remember(token) {
    OkHttpClient.Builder()
        .addInterceptor { chain ->
            val request = chain.request()
            val authed = token?.let {
                request.newBuilder().header("Authorization", "Bearer $it").build()
            } ?: request
            chain.proceed(authed)
        }
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()
}

/** 普通 Markdown（无公式/mermaid）用 Markwon 渲染，体积小、可选词。 */
@Composable
fun ComposeMarkdown(
    markdown: String,
    tokenProvider: () -> String?,
    modifier: Modifier = Modifier,
    textSize: Float = 16f,
) {
    val context = LocalContext.current
    val textColor = MaterialTheme.colorScheme.onSurface.toArgb()
    val linkColor = MaterialTheme.colorScheme.primary.toArgb()
    val client = rememberAuthedClient(tokenProvider())
    val markwon = remember(client) {
        Markwon.builder(context)
            .usePlugin(
                ImagesPlugin.create { plugin ->
                    plugin.addSchemeHandler(OkHttpSchemeHandler(client))
                }
            )
            .usePlugin(TablePlugin.create(context))
            .usePlugin(StrikethroughPlugin.create())
            .build()
    }
    AndroidView(
        modifier = modifier,
        factory = { ctx ->
            TextView(ctx).apply {
                setTextColor(textColor)
                setLinkTextColor(linkColor)
                setBackgroundColor(Color.TRANSPARENT)
                movementMethod = LinkMovementMethod.getInstance()
                setLineSpacing(0f, 1.25f)
            }
        },
        update = { view ->
            view.setTextColor(textColor)
            view.setLinkTextColor(linkColor)
            view.textSize = textSize
            markwon.setMarkdown(view, markdown)
        },
    )
}

/**
 * 离线富文本渲染（markdown-it + KaTeX + Mermaid），资源由 shouldInterceptRequest 从 assets 供给。
 * [fitContent] 为 true 时按 JS 回报的内容高度自适应（可配合 [maxHeight] 上限内滚动），适合聊天气泡；
 * 阅读页保持 fillMaxSize 整页滚动。
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun RichMarkdownView(
    markdown: String,
    apiBase: String,
    tokenProvider: () -> String?,
    modifier: Modifier = Modifier,
    fitContent: Boolean = false,
    maxHeight: Dp = Dp.Unspecified,
    compact: Boolean = false,
) {
    val context = LocalContext.current
    val dark = MaterialTheme.colorScheme.background.luminance() < 0.5f
    val config = RichMarkdownConfig(
        markdown = markdown,
        dark = dark,
        text = argbHex(MaterialTheme.colorScheme.onSurface),
        muted = argbHex(MaterialTheme.colorScheme.onSurfaceVariant),
        link = argbHex(MaterialTheme.colorScheme.primary),
        codeBg = argbHex(MaterialTheme.colorScheme.surfaceVariant),
        border = argbHex(MaterialTheme.colorScheme.outlineVariant),
        compact = compact,
    )
    val html = remember(context) {
        runCatching {
            context.assets.open("reader/index.html").bufferedReader(Charsets.UTF_8).use { it.readText() }
        }.getOrElse { "" }
    }
    val origin = remember(apiBase) { serverOrigin(apiBase) }
    // wrapper 与服务器同 scheme：http 服务器配 https 合成源会被 WebView 当混合内容拦掉
    val wrapperUrl = origin?.let { "${it.substringBefore("://")}://$RICH_READER_HOST/reader/index.html" }
    val serverHost = origin?.let { runCatching { URI(it).host }.getOrNull() }
    var contentHeight by remember { mutableIntStateOf(0) }
    LaunchedEffect(markdown) { contentHeight = 0 }

    if (wrapperUrl == null || html.isBlank()) {
        val fallback = if (fitContent) Modifier else Modifier.fillMaxSize()
        Text(markdown, modifier.then(fallback).padding(16.dp))
        return
    }

    val sizeModifier = if (fitContent) {
        val height = if (contentHeight > 0) contentHeight.toFloat().dp else 1.dp
        if (maxHeight != Dp.Unspecified) Modifier.heightIn(max = maxHeight).height(height)
        else Modifier.height(height)
    } else {
        Modifier
    }

    AndroidView(
        modifier = modifier.then(sizeModifier),
        factory = { ctx ->
            WebView(ctx).apply {
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = false
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                settings.loadsImagesAutomatically = true
                settings.setSupportZoom(false)
                settings.textZoom = 100
                settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                isNestedScrollingEnabled = true
                overScrollMode = WebView.OVER_SCROLL_NEVER
                setBackgroundColor(Color.TRANSPARENT)
                addJavascriptInterface(
                    HeightBridge { height -> if (fitContent) contentHeight = height },
                    "KHHost",
                )
                webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        view: WebView?,
                        request: WebResourceRequest?,
                    ): Boolean {
                        val url = request?.url ?: return true
                        val scheme = url.scheme?.lowercase()
                        if (scheme == "http" || scheme == "https") {
                            runCatching {
                                context.startActivity(
                                    Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                                )
                            }
                        }
                        return true
                    }

                    override fun shouldInterceptRequest(
                        view: WebView?,
                        request: WebResourceRequest?,
                    ): WebResourceResponse? {
                        val url = request?.url ?: return null
                        if (url.host == RICH_READER_HOST) {
                            val path = url.path.orEmpty()
                            if (!path.startsWith("/reader/")) return null
                            return serveReaderAsset(context, path.removePrefix("/reader/"))
                        }
                        if (serverHost != null && url.host == serverHost && url.path.orEmpty().contains("/objects/")) {
                            return fetchAuthed(url.toString(), tokenProvider())
                        }
                        return null
                    }

                    override fun onPageFinished(view: WebView?, url: String?) {
                        val current = view?.tag as? RichMarkdownConfig ?: return
                        val js = "window.KHReader&&window.KHReader.render(" +
                            JSONObject.quote(current.markdown) +
                            ",{dark:${current.dark},text:'${current.text}',muted:'${current.muted}'," +
                            "link:'${current.link}',codeBg:'${current.codeBg}',border:'${current.border}'," +
                            "compact:${current.compact}})"
                        view.evaluateJavascript(js, null)
                    }
                }
                tag = config
                loadDataWithBaseURL(wrapperUrl, html, "text/html", "utf-8", null)
            }
        },
        update = { web ->
            if (web.tag != config) {
                web.tag = config
                web.loadDataWithBaseURL(wrapperUrl, html, "text/html", "utf-8", null)
            }
        },
    )
}

/** JS 线程回调 → 主线程更新 Compose 高度。 */
private class HeightBridge(private val onHeight: (Int) -> Unit) {
    @JavascriptInterface
    fun reportHeight(height: Int) {
        val clamped = height.coerceIn(0, 100_000)
        Handler(Looper.getMainLooper()).post { onHeight(clamped) }
    }
}

private fun argbHex(color: androidx.compose.ui.graphics.Color): String =
    "#%06X".format(0xFFFFFF and color.toArgb())

private fun serveReaderAsset(context: android.content.Context, name: String): WebResourceResponse? {
    val clean = name.substringBefore('?').substringBefore('#')
    if (clean.isBlank() || clean.contains("..")) return null
    val stream = runCatching { context.assets.open("reader/$clean") }.getOrNull() ?: return null
    val mime = when (clean.substringAfterLast('.', "").lowercase()) {
        "js", "mjs" -> "text/javascript"
        "css" -> "text/css"
        "html" -> "text/html"
        "json" -> "application/json"
        "woff2" -> "font/woff2"
        "woff" -> "font/woff"
        "ttf" -> "font/ttf"
        "svg" -> "image/svg+xml"
        else -> "application/octet-stream"
    }
    return WebResourceResponse(mime, if (mime.startsWith("font/")) null else "utf-8", stream)
}
