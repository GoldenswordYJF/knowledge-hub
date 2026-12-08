package com.knowledgehub.feature.reader

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.net.Uri
import android.os.Environment
import android.text.method.LinkMovementMethod
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import android.widget.Toast
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.knowledgehub.core.data.MediaUrls
import com.knowledgehub.core.model.PageDetail
import com.knowledgehub.core.model.PageObjectInfo
import com.knowledgehub.core.ui.pageCategoryLabel
import com.knowledgehub.core.ui.pageTypeLabel
import com.knowledgehub.core.ui.relativeTime
import io.noties.markwon.Markwon
import io.noties.markwon.ext.strikethrough.StrikethroughPlugin
import io.noties.markwon.ext.tables.TablePlugin
import io.noties.markwon.image.ImagesPlugin
import kotlinx.coroutines.Dispatchers
import org.json.JSONObject
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReaderRoute(
    onBack: () -> Unit,
    onEdit: (String) -> Unit,
    onAsk: (String) -> Unit,
    viewModel: ReaderViewModel = hiltViewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val page = state.page
    val trash = viewModel.trash
    val canEdit = page != null && page.type == "note" && page.myLevel == "editor" && !trash
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(
                        (if (trash) "回收站 · " else "") + (page?.title?.ifBlank { "未命名" } ?: "阅读"),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = {
                    if (page != null && !trash) {
                        TextButton(onClick = { onAsk(page.id) }) { Text("问 AI") }
                    }
                    if (page != null && page.type == "file" && page.objects.isNotEmpty()) {
                        val context = LocalContext.current
                        TextButton(onClick = {
                            downloadObject(context, viewModel.apiBase, page, viewModel.accessToken())
                        }) { Text("下载") }
                    }
                    IconButton(onClick = viewModel::load) {
                        Icon(Icons.Filled.Refresh, contentDescription = "刷新")
                    }
                    if (canEdit && page != null) {
                        IconButton(onClick = { onEdit(page.id) }) {
                            Icon(Icons.Filled.Edit, contentDescription = "编辑")
                        }
                    }
                },
            )
        },
    ) { insets ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(insets),
        ) {
            when {
                state.loading -> CircularProgressIndicator(Modifier.align(Alignment.Center))
                state.error != null -> Text(
                    state.error.orEmpty(),
                    modifier = Modifier
                        .align(Alignment.Center)
                        .padding(24.dp),
                    color = MaterialTheme.colorScheme.error,
                )
                page != null -> ReaderBody(
                    page = page,
                    apiBase = viewModel.apiBase,
                    serverBase = viewModel.serverBase,
                    tokenProvider = viewModel::accessToken,
                )
            }
        }
    }
}

@Composable
private fun ReaderBody(
    page: PageDetail,
    apiBase: String,
    serverBase: String,
    tokenProvider: () -> String?,
) {
    when {
        page.type == "webclip" -> WebClipContent(page, apiBase, serverBase, tokenProvider)
        page.type == "file" -> FileContent(page, apiBase, tokenProvider)
        page.contentSchema == "markdown-v1" || page.type == "note" -> MarkdownContent(page, apiBase, tokenProvider)
        else -> MarkdownContent(page, apiBase, tokenProvider)
    }
}

@Composable
private fun MarkdownContent(page: PageDetail, apiBase: String, tokenProvider: () -> String?) {
    val markdown = MediaUrls.rewriteMarkdown(page.markdown.orEmpty(), apiBase)

    if (markdown.isBlank()) {
        Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
            Text("空白笔记", color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        return
    }

    if (needsRichMarkdown(markdown)) {
        RichMarkdownView(markdown, apiBase, tokenProvider)
        return
    }

    val context = LocalContext.current
    val textColor = MaterialTheme.colorScheme.onSurface.toArgb()
    val linkColor = MaterialTheme.colorScheme.primary.toArgb()
    val token = tokenProvider()
    val client = rememberClient(token)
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

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 12.dp),
    ) {
        AndroidView(
            modifier = Modifier.fillMaxWidth(),
            factory = { ctx ->
                TextView(ctx).apply {
                    setTextColor(textColor)
                    setLinkTextColor(linkColor)
                    textSize = 16f
                    setLineSpacing(0f, 1.25f)
                    setBackgroundColor(Color.TRANSPARENT)
                    movementMethod = LinkMovementMethod.getInstance()
                }
            },
            update = { view ->
                view.setTextColor(textColor)
                view.setLinkTextColor(linkColor)
                markwon.setMarkdown(view, markdown)
            },
        )
    }
}

@Composable
private fun rememberClient(token: String?): OkHttpClient = remember(token) {
    OkHttpClient.Builder()
        .addInterceptor { chain ->
            val request = chain.request()
            val authed = token?.let {
                request.newBuilder().header("Authorization", "Bearer $it").build()
            } ?: request
            chain.proceed(authed)
        }
        .connectTimeout(10, java.util.concurrent.TimeUnit.SECONDS)
        .readTimeout(30, java.util.concurrent.TimeUnit.SECONDS)
        .build()
}

private const val RICH_READER_HOST = "khreader.local"

private data class RichMarkdownConfig(
    val markdown: String,
    val dark: Boolean,
    val text: String,
    val muted: String,
    val link: String,
    val codeBg: String,
    val border: String,
)

/**
 * 文档含 mermaid 围栏或公式时改用离线 WebView 渲染（markdown-it + KaTeX + Mermaid），
 * 与 Web 阅读区同引擎；普通笔记仍走 Markwon，避免无谓的整页替换。
 */
private fun needsRichMarkdown(markdown: String): Boolean {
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

private fun argbHex(color: androidx.compose.ui.graphics.Color): String =
    "#%06X".format(0xFFFFFF and color.toArgb())

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun RichMarkdownView(
    markdown: String,
    apiBase: String,
    tokenProvider: () -> String?,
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

    if (wrapperUrl == null || html.isBlank()) {
        Text(markdown, Modifier.fillMaxSize().padding(16.dp))
        return
    }

    AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { ctx ->
            WebView(ctx).apply {
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = false
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                settings.loadsImagesAutomatically = true
                settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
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
                            "link:'${current.link}',codeBg:'${current.codeBg}',border:'${current.border}'})"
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

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun WebClipContent(
    page: PageDetail,
    apiBase: String,
    serverBase: String,
    tokenProvider: () -> String?,
) {
    // 应用内深色开关是手动设置的，不能跟随系统：以当前主题背景亮度判定
    val dark = MaterialTheme.colorScheme.background.luminance() < 0.5f
    val html = buildWebClipHtml(page.html.orEmpty(), apiBase, dark)
    val serverHost = remember(serverBase) { runCatching { Uri.parse(serverBase).host }.getOrNull() }

    Column(Modifier.fillMaxSize()) {
        page.sourceUrl?.takeIf { it.isNotBlank() }?.let { source ->
            Text(
                "来源：$source",
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        AndroidView(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f),
            factory = { ctx ->
                WebView(ctx).apply {
                    settings.javaScriptEnabled = false
                    settings.domStorageEnabled = false
                    settings.allowFileAccess = false
                    settings.allowContentAccess = false
                    settings.loadsImagesAutomatically = true
                    settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                    webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(
                            view: WebView?,
                            request: WebResourceRequest?,
                        ): Boolean = true

                        override fun shouldInterceptRequest(
                            view: WebView?,
                            request: WebResourceRequest?,
                        ): WebResourceResponse? {
                            val url = request?.url ?: return null
                            if (serverHost == null || url.host != serverHost) return null
                            if (!url.path.orEmpty().contains("/objects/")) return null
                            return fetchAuthed(url.toString(), tokenProvider())
                        }
                    }
                    tag = html
                    loadDataWithBaseURL(serverBase.ifBlank { null }, html, "text/html", "utf-8", null)
                }
            },
            update = { web ->
                if (web.tag != html) {
                    web.tag = html
                    web.loadDataWithBaseURL(serverBase.ifBlank { null }, html, "text/html", "utf-8", null)
                }
            },
        )
    }
}

// 剪藏页保留原站排版，但原站常把浅底深字写成内联样式；这里用 !important 强制正文颜色与背景
// 跟随应用主题，避免深色模式下深字落在深底上。链接/代码/引用再单独恢复语义色。
private val ClipDarkCss = """
    :root{color-scheme:dark}
    html,body{margin:0;padding:0;background:#0F1115 !important;color:#E5E7EB !important}
    body{padding:16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
    font-size:16px;line-height:1.65;word-wrap:break-word;overflow-wrap:break-word}
    body *{color:inherit !important;background-color:transparent !important;border-color:#30363D !important}
    a,a *{color:#58A6FF !important;text-decoration:underline}
    pre,code{background:#1F242B !important;color:#E5E7EB !important}
    pre{overflow-x:auto;padding:10px;border-radius:8px}
    code{font-family:ui-monospace,Menlo,monospace;font-size:14px}
    mark{background:#5C4911 !important;color:#F5E9C6 !important}
    blockquote{border-left:3px solid #30363D !important;color:#9DA7B3 !important}
    table{border-collapse:collapse;max-width:100%;display:block;overflow-x:auto}
    td,th{border:1px solid #30363D !important;padding:6px 8px}
    img{max-width:100%;height:auto;opacity:.95}
""".trimIndent()

private val ClipLightCss = """
    :root{color-scheme:light}
    html,body{margin:0;padding:0;background:#FFFFFF !important;color:#1F2328 !important}
    body{padding:16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
    font-size:16px;line-height:1.65;word-wrap:break-word;overflow-wrap:break-word}
    body *{color:inherit !important;background-color:transparent !important;border-color:#D0D7DE !important}
    a,a *{color:#0969DA !important;text-decoration:underline}
    pre,code{background:#F6F8FA !important;color:#1F2328 !important}
    pre{overflow-x:auto;padding:10px;border-radius:8px}
    code{font-family:ui-monospace,Menlo,monospace;font-size:14px}
    mark{background:#FFF8C5 !important;color:#1F2328 !important}
    blockquote{border-left:3px solid #D0D7DE !important;color:#57606A !important}
    table{border-collapse:collapse;max-width:100%;display:block;overflow-x:auto}
    td,th{border:1px solid #D0D7DE !important;padding:6px 8px}
    img{max-width:100%;height:auto}
""".trimIndent()

private fun buildWebClipHtml(raw: String, apiBase: String, dark: Boolean): String {
    val rewritten = MediaUrls.rewriteHtml(raw, apiBase)
    val head = "<meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
        "<style>${if (dark) ClipDarkCss else ClipLightCss}</style>"
    val headTag = Regex("<head[^>]*>", RegexOption.IGNORE_CASE)
    return when {
        !rewritten.contains("<html", ignoreCase = true) ->
            "<!doctype html><html><head>$head</head><body>$rewritten</body></html>"
        headTag.containsMatchIn(rewritten) -> headTag.replaceFirst(rewritten, head)
        else -> Regex("<html[^>]*>", RegexOption.IGNORE_CASE)
            .replaceFirst(rewritten, "$0<head>$head</head>")
    }
}

private fun fetchAuthed(url: String, token: String?): WebResourceResponse? = runCatching {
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

private val MESH_PREVIEW_EXTS = setOf("stl", "obj", "ply", "glb", "gltf")
private const val MESH_PREVIEW_MAX_BYTES = 64L * 1024 * 1024
private const val MESH_ORIGIN = "https://khmesh.local/mesh/index.html"

/** 与 Web 同一上限：drawio 超 16 MB 不起帧，只留抽取正文。 */
private const val DRAWIO_MAX_BYTES = 16L * 1024 * 1024

/** 包装页的合成域名；scheme 跟随服务器（http 服务器配 https 合成源会被 WebView 当混合内容拦掉）。 */
private const val DRAWIO_HOST = "khdx.local"

private fun extOf(page: PageDetail): String? {
    val name = page.filename?.takeIf { it.isNotBlank() } ?: page.title
    return Regex("\\.([A-Za-z0-9]{1,10})$").find(name.trim())?.groupValues?.get(1)?.lowercase()
}

private fun meshExtOf(page: PageDetail): String? = extOf(page)?.takeIf { it in MESH_PREVIEW_EXTS }

private fun isDrawio(page: PageDetail): Boolean = extOf(page) == "drawio"

/** apiBase（…/api/v1）→ viewer 静态资源所在的源；API 前缀不能拼进 viewer 地址。 */
private fun serverOrigin(apiBase: String): String? = runCatching {
    val uri = URI(apiBase)
    val scheme = uri.scheme?.lowercase()
    val host = uri.host
    if ((scheme != "http" && scheme != "https") || host.isNullOrBlank()) return null
    val port = if (uri.port > 0) ":${uri.port}" else ""
    "$scheme://$host$port"
}.getOrNull()

@Composable
private fun FileContent(page: PageDetail, apiBase: String, tokenProvider: () -> String?) {
    val imageObject = page.objects.firstOrNull { it.mime.startsWith("image/") }
    val meshExt = meshExtOf(page)
    val sourceObject = page.objects.firstOrNull { it.role == "source" } ?: page.objects.firstOrNull()
    val meshObject = sourceObject
    val drawioObject = if (isDrawio(page)) sourceObject else null
    val drawioTooBig = drawioObject != null && drawioObject.size > DRAWIO_MAX_BYTES
    Column(Modifier.fillMaxSize()) {
        FileMeta(page)
        when {
            imageObject != null -> Column(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState()),
            ) {
                AuthImage(
                    url = "${apiBase.trimEnd('/')}/pages/${page.id}/objects/${imageObject.id}/preview",
                    token = tokenProvider(),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            drawioObject != null && !drawioTooBig -> DrawioPreview(
                page = page,
                obj = drawioObject,
                apiBase = apiBase,
                tokenProvider = tokenProvider,
            )
            meshExt != null && meshObject != null -> MeshPreview(
                page = page,
                obj = meshObject,
                ext = meshExt,
                apiBase = apiBase,
                tokenProvider = tokenProvider,
            )
            // 文本类上传（md/txt/json 等）正文由服务端存在 content.markdown，与 Web 阅读区同一数据源
            page.markdown?.isNotBlank() == true -> MarkdownContent(page, apiBase, tokenProvider)
            page.pageTexts.isNotEmpty() -> LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                items(page.pageTexts) { textPage ->
                    Column {
                        Text(
                            "第 ${textPage.pageNo} 页",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.primary,
                        )
                        Text(textPage.text, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
            drawioTooBig -> Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                Text(
                    "图形超过 ${DRAWIO_MAX_BYTES / 1024 / 1024} MB，只显示抽取文字（可下载原文件）",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            pageCategoryLabel(page.type, page.title, page.filename, page.mime) == "三维模型" -> Box(
                Modifier.fillMaxSize().padding(24.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    "该三维格式暂不支持在线预览（支持 stl/obj/ply/glb/gltf），可下载原文件",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            else -> Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                Text(
                    "该文件暂无可预览内容",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun MeshPreview(
    page: PageDetail,
    obj: PageObjectInfo,
    ext: String,
    apiBase: String,
    tokenProvider: () -> String?,
) {
    val context = LocalContext.current
    // 与剪藏一致：应用内深浅色是手动开关的，不能跟随系统
    val dark = MaterialTheme.colorScheme.background.luminance() < 0.5f
    val html = remember(context) {
        runCatching {
            context.assets.open("mesh/index.html").bufferedReader(Charsets.UTF_8).use { it.readText() }
        }.getOrElse { "" }
    }
    val viewerUrl = "$MESH_ORIGIN?ext=$ext&theme=${if (dark) "dark" else "light"}"
    val tooBig = obj.size > MESH_PREVIEW_MAX_BYTES
    Column(Modifier.fillMaxSize()) {
        Text(
            if (tooBig) {
                "模型超过 ${MESH_PREVIEW_MAX_BYTES / 1024 / 1024} MB，暂不加载预览（可下载原文件）"
            } else {
                "三维预览 · 单指拖动旋转、双指缩放平移"
            },
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (tooBig || html.isBlank()) {
            Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                Text("可下载后在本地查看该模型", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        } else {
            AndroidView(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
                factory = { ctx ->
                    WebView(ctx).apply {
                        settings.javaScriptEnabled = true
                        settings.domStorageEnabled = false
                        settings.allowFileAccess = false
                        settings.allowContentAccess = false
                        settings.loadsImagesAutomatically = false
                        settings.cacheMode = WebSettings.LOAD_NO_CACHE
                        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                        webChromeClient = object : WebChromeClient() {
                            override fun onConsoleMessage(m: ConsoleMessage?): Boolean {
                                m?.let { Log.d("KHMesh", "${it.message()} @${it.lineNumber()}") }
                                return true
                            }
                        }
                        webViewClient = object : WebViewClient() {
                            override fun shouldOverrideUrlLoading(
                                view: WebView?,
                                request: WebResourceRequest?,
                            ): Boolean = true

                            override fun shouldInterceptRequest(
                                view: WebView?,
                                request: WebResourceRequest?,
                            ): WebResourceResponse? {
                                val url = request?.url ?: return null
                                if (url.host != "khmesh.local") return null
                                val path = url.path.orEmpty()
                                return when {
                                    path == "/data/object" ->
                                        fetchObjectStream(apiBase, page.id, obj.id, tokenProvider())
                                    path.startsWith("/mesh/") ->
                                        serveAsset(context, "mesh/" + path.removePrefix("/mesh/"))
                                    else -> null
                                }
                            }
                        }
                        tag = viewerUrl
                        loadDataWithBaseURL(viewerUrl, html, "text/html", "utf-8", null)
                    }
                },
                update = { web ->
                    if (web.tag != viewerUrl) {
                        web.tag = viewerUrl
                        web.loadDataWithBaseURL(viewerUrl, html, "text/html", "utf-8", null)
                    }
                },
            )
        }
    }
}

/**
 * `.drawio` 文件页：本地包装页（assets/drawio/index.html）负责取 xml、判形状库、起帧与喂入；
 * 帧里跑服务器自持的离线 viewer（sandbox=allow-scripts，opaque origin），xml 只走 postMessage。
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun DrawioPreview(
    page: PageDetail,
    obj: PageObjectInfo,
    apiBase: String,
    tokenProvider: () -> String?,
) {
    val context = LocalContext.current
    val dark = MaterialTheme.colorScheme.background.luminance() < 0.5f
    val html = remember(context) {
        runCatching {
            context.assets.open("drawio/index.html").bufferedReader(Charsets.UTF_8).use { it.readText() }
        }.getOrElse { "" }
    }
    val origin = remember(apiBase) { serverOrigin(apiBase) }
    val wrapperUrl = origin?.let {
        val scheme = it.substringBefore("://")
        "$scheme://$DRAWIO_HOST/drawio/index.html?server=${Uri.encode(it)}&theme=${if (dark) "dark" else "light"}"
    }
    Column(Modifier.fillMaxSize()) {
        Text(
            "drawio 预览 · 只读（离线渲染）",
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (origin == null || wrapperUrl == null || html.isBlank()) {
            Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                Text("服务地址无效，无法启动预览", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        } else {
            AndroidView(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
                factory = { ctx ->
                    WebView(ctx).apply {
                        settings.javaScriptEnabled = true
                        settings.domStorageEnabled = true
                        settings.allowFileAccess = false
                        settings.allowContentAccess = false
                        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                        webViewClient = object : WebViewClient() {
                            // 只挡顶层导航；帧内是 opaque origin 的 viewer 自己，不归这里管。
                            override fun shouldOverrideUrlLoading(
                                view: WebView?,
                                request: WebResourceRequest?,
                            ): Boolean = request?.isForMainFrame == true

                            override fun shouldInterceptRequest(
                                view: WebView?,
                                request: WebResourceRequest?,
                            ): WebResourceResponse? {
                                val url = request?.url ?: return null
                                if (url.host != DRAWIO_HOST) return null
                                val path = url.path.orEmpty()
                                return when {
                                    path == "/data/object" ->
                                        fetchObjectStream(apiBase, page.id, obj.id, tokenProvider())
                                    else -> null
                                }
                            }
                        }
                        tag = wrapperUrl
                        loadDataWithBaseURL(wrapperUrl, html, "text/html", "utf-8", null)
                    }
                },
                update = { web ->
                    if (web.tag != wrapperUrl) {
                        web.tag = wrapperUrl
                        web.loadDataWithBaseURL(wrapperUrl, html, "text/html", "utf-8", null)
                    }
                },
            )
        }
    }
}

private fun serveAsset(context: android.content.Context, name: String): WebResourceResponse? {
    if (name.isBlank() || name.contains("..")) return null
    val stream = runCatching { context.assets.open(name) }.getOrNull() ?: return null
    val mime = when (name.substringAfterLast('.', "").lowercase()) {
        "js", "mjs" -> "text/javascript"
        "html" -> "text/html"
        "css" -> "text/css"
        "json" -> "application/json"
        else -> "application/octet-stream"
    }
    return WebResourceResponse(mime, "utf-8", stream)
}

private fun fetchObjectStream(
    apiBase: String,
    pageId: String,
    objectId: String,
    token: String?,
): WebResourceResponse? = runCatching {
    val conn = (URL("${apiBase.trimEnd('/')}/pages/$pageId/objects/$objectId/download").openConnection() as HttpURLConnection).apply {
        connectTimeout = 10_000
        readTimeout = 60_000
        instanceFollowRedirects = true
        token?.takeIf { it.isNotBlank() }?.let { setRequestProperty("Authorization", "Bearer $it") }
    }
    val code = conn.responseCode
    if (code !in 200..299) {
        conn.disconnect()
        val body = "原文件读取失败（HTTP $code）".toByteArray(Charsets.UTF_8)
        return WebResourceResponse(
            "text/plain",
            "utf-8",
            code,
            "",
            mapOf("Cache-Control" to "no-store"),
            body.inputStream(),
        )
    }
    val mime = conn.contentType?.substringBefore(';') ?: "application/octet-stream"
    WebResourceResponse(mime, null, conn.inputStream)
}.getOrNull()

@Composable
private fun FileMeta(page: PageDetail) {
    val parts = buildList {
        add(pageCategoryLabel(page.type, page.title, page.filename, page.mime))
        page.filename?.takeIf { it.isNotBlank() }?.let { add(it) }
        page.mime?.takeIf { it.isNotBlank() }?.let { add(it) }
        page.contentSize?.takeIf { it > 0 }?.let { add(formatBytes(it)) }
        page.pageTexts.takeIf { it.isNotEmpty() }?.let { add("已提取 ${it.size} 页文本") }
        page.updatedAt?.let { add(relativeTime(it)) }
    }
    if (parts.isEmpty()) return
    Text(
        parts.joinToString(" · "),
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
    )
}

@Composable
private fun AuthImage(url: String, token: String?, modifier: Modifier = Modifier) {
    val bitmap by produceState<Bitmap?>(initialValue = null, url, token) {
        value = withContext(Dispatchers.IO) {
            runCatching {
                val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 10_000
                    readTimeout = 30_000
                    token?.let { setRequestProperty("Authorization", "Bearer $it") }
                }
                conn.inputStream.use { BitmapFactory.decodeStream(it) }
            }.getOrNull()
        }
    }
    val image = bitmap
    if (image != null) {
        androidx.compose.foundation.Image(
            bitmap = image.asImageBitmap(),
            contentDescription = null,
            modifier = modifier,
            contentScale = ContentScale.FillWidth,
        )
    } else {
        Box(
            modifier = modifier.padding(24.dp),
            contentAlignment = Alignment.Center,
        ) { CircularProgressIndicator() }
    }
}

private fun downloadObject(context: android.content.Context, apiBase: String, page: PageDetail, token: String?) {
    val obj = page.objects.firstOrNull { it.role == "source" } ?: page.objects.firstOrNull() ?: return
    val rawName = page.filename?.takeIf { it.isNotBlank() } ?: "${page.title.ifBlank { "file" }}"
    val safe = rawName.replace(Regex("[\\\\/:*?\"<>|]"), "_")
    val stamped = "${safe.substringBeforeLast('.', safe)}-${System.currentTimeMillis()}" +
        safe.substringAfterLast('.', "").let { if (it.isBlank()) "" else ".$it" }
    val url = "${apiBase.trimEnd('/')}/pages/${page.id}/objects/${obj.id}/download"
    val request = DownloadManager.Request(Uri.parse(url))
        .setTitle(stamped)
        .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, stamped)
    obj.mime.takeIf { it.isNotBlank() }?.let { request.setMimeType(it) }
    token?.takeIf { it.isNotBlank() }?.let { request.addRequestHeader("Authorization", "Bearer $it") }
    runCatching {
        context.getSystemService(DownloadManager::class.java).enqueue(request)
        Toast.makeText(context, "已开始下载：$stamped", Toast.LENGTH_SHORT).show()
    }.onFailure {
        Toast.makeText(context, "下载失败：${it.message ?: "未知错误"}", Toast.LENGTH_LONG).show()
    }
}

private fun formatBytes(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> "%.1f KB".format(bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> "%.1f MB".format(bytes / 1024.0 / 1024.0)
    else -> "%.2f GB".format(bytes / 1024.0 / 1024.0 / 1024.0)
}
