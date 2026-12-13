package com.knowledgehub.feature.assistant

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.knowledgehub.core.data.MediaUrls
import com.knowledgehub.core.markdown.ComposeMarkdown
import com.knowledgehub.core.markdown.RichMarkdownView
import com.knowledgehub.core.markdown.needsRichMarkdown
import com.knowledgehub.core.model.Citation
import com.knowledgehub.core.ui.KhInputBar

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AssistantRoute(
    onBack: () -> Unit,
    onOpenPage: (String) -> Unit,
    viewModel: AssistantViewModel = hiltViewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(if (viewModel.isPageScope) "文档问答" else "问 AI") },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
            )
        },
    ) { insets ->
        AssistantPanel(
            state = state,
            apiBase = viewModel.apiBase,
            tokenProvider = viewModel::accessToken,
            onInputChange = viewModel::onInputChange,
            onSend = viewModel::send,
            onStop = viewModel::stop,
            onRegenerate = viewModel::regenerate,
            onOpenPage = onOpenPage,
            modifier = Modifier.padding(insets),
        )
    }
}

@Composable
fun AssistantPanel(
    state: AssistantUiState,
    apiBase: String,
    tokenProvider: () -> String?,
    onInputChange: (String) -> Unit,
    onSend: () -> Unit,
    onStop: () -> Unit,
    onRegenerate: () -> Unit,
    onOpenPage: (String) -> Unit,
    modifier: Modifier = Modifier,
    inputToolbar: (@Composable () -> Unit)? = null,
) {
    val listState = rememberLazyListState()
    val lastTextLength = state.messages.lastOrNull()?.text?.length ?: 0

    LaunchedEffect(state.messages.size, lastTextLength) {
        if (state.messages.isNotEmpty()) {
            runCatching { listState.scrollToItem(state.messages.size - 1) }
        }
    }

    Column(modifier.fillMaxSize().imePadding()) {
        if (state.expired) {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                color = MaterialTheme.colorScheme.errorContainer,
            ) {
                Text(
                    "回答已结束，请从历史查看或重新提问",
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onErrorContainer,
                )
            }
        }

        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (state.messages.isEmpty()) {
                item {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 48.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text("问问你的知识库", style = MaterialTheme.typography.titleMedium)
                        Text(
                            "例如：最近的项目进展有哪些？",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
            val streamingId = state.messages.lastOrNull()?.takeIf { state.streaming }?.id
            items(state.messages, key = { it.id }) { message ->
                MessageBubble(
                    message = message,
                    streaming = message.id == streamingId,
                    apiBase = apiBase,
                    tokenProvider = tokenProvider,
                    onOpenPage = onOpenPage,
                    onRegenerate = onRegenerate,
                )
            }
        }

        if (state.resuming) {
            Row(
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                Spacer(Modifier.size(8.dp))
                Text(
                    "正在续传…",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        KhInputBar(
            value = state.input,
            onValueChange = onInputChange,
            placeholder = "输入消息与 AI 聊天",
            hint = "基于知识库回答",
            leadingIcon = { AiSparkleIcon() },
            toolbar = inputToolbar,
            actionIcon = Icons.AutoMirrored.Filled.Send,
            actionDescription = if (state.streaming) "停止回答" else "发送",
            onAction = if (state.streaming) onStop else onSend,
            enabled = !state.streaming,
            actionEnabled = state.input.isNotBlank(),
            streaming = state.streaming,
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
        )
    }
}

@Composable
private fun AiSparkleIcon() {
    val color = MaterialTheme.colorScheme.onSurfaceVariant
    Canvas(Modifier.size(16.dp)) {
        val cx = size.width / 2f
        val cy = size.height / 2f
        val r = size.minDimension / 2f
        val path = Path().apply {
            moveTo(cx, cy - r)
            quadraticBezierTo(cx + r * 0.12f, cy - r * 0.12f, cx + r, cy)
            quadraticBezierTo(cx + r * 0.12f, cy + r * 0.12f, cx, cy + r)
            quadraticBezierTo(cx - r * 0.12f, cy + r * 0.12f, cx - r, cy)
            quadraticBezierTo(cx - r * 0.12f, cy - r * 0.12f, cx, cy - r)
            close()
        }
        drawPath(path, color)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MessageBubble(
    message: ChatMessage,
    streaming: Boolean,
    apiBase: String,
    tokenProvider: () -> String?,
    onOpenPage: (String) -> Unit,
    onRegenerate: () -> Unit,
) {
    val isUser = message.role == "user"
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
    ) {
        Surface(
            modifier = Modifier.fillMaxWidth(if (isUser) 0.85f else 0.95f),
            shape = RoundedCornerShape(14.dp),
            color = if (isUser) {
                MaterialTheme.colorScheme.primaryContainer
            } else {
                MaterialTheme.colorScheme.surfaceVariant
            },
        ) {
            Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                when {
                    message.text.isNotBlank() && !isUser && !streaming ->
                        AssistantAnswer(message.text, apiBase, tokenProvider)
                    message.text.isNotBlank() ->
                        SelectionContainer {
                            Text(message.text, style = MaterialTheme.typography.bodyMedium)
                        }
                    !isUser && streaming ->
                        Text(
                            "正在思考…",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                }
                if (message.citations.isNotEmpty()) {
                    Spacer(Modifier.size(8.dp))
                    CitationChips(message.citations, onOpenPage)
                }
                if (message.failed) {
                    TextButton(onClick = onRegenerate, contentPadding = PaddingValues(0.dp)) {
                        Text("重试")
                    }
                }
            }
        }
    }
}

/** 流式结束后再渲染富文本：公式/mermaid 走离线 WebView（整条铺开，由消息列表统一滚动），其余走 Markwon。 */
@Composable
private fun AssistantAnswer(text: String, apiBase: String, tokenProvider: () -> String?) {
    val markdown = MediaUrls.rewriteMarkdown(text, apiBase)
    if (needsRichMarkdown(markdown)) {
        RichMarkdownView(
            markdown = markdown,
            apiBase = apiBase,
            tokenProvider = tokenProvider,
            modifier = Modifier.fillMaxWidth(),
            fitContent = true,
            compact = true,
        )
    } else {
        SelectionContainer {
            ComposeMarkdown(
                markdown = markdown,
                tokenProvider = tokenProvider,
                modifier = Modifier.fillMaxWidth(),
                textSize = 15f,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CitationChips(citations: List<Citation>, onOpenPage: (String) -> Unit) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        citations.forEach { citation ->
            Surface(
                shape = RoundedCornerShape(8.dp),
                color = MaterialTheme.colorScheme.secondaryContainer,
            ) {
                Text(
                    citation.title.ifBlank { "来源" },
                    modifier = Modifier
                        .clickable { onOpenPage(citation.pageId) }
                        .padding(horizontal = 8.dp, vertical = 5.dp),
                    style = MaterialTheme.typography.labelSmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    color = MaterialTheme.colorScheme.onSecondaryContainer,
                )
            }
        }
    }
}
