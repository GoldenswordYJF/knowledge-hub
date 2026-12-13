package com.knowledgehub.feature.search

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.knowledgehub.core.datastore.AppPreferences.SearchHistoryEntry
import com.knowledgehub.core.model.SearchHit
import com.knowledgehub.core.ui.KhInputBar
import com.knowledgehub.core.ui.pageTypeLabel
import com.knowledgehub.feature.assistant.AssistantPanel
import com.knowledgehub.feature.assistant.AssistantViewModel
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private const val MODE_SEARCH = 0
private const val MODE_AI = 1

@Composable
fun SearchRoute(
    onOpenPage: (String) -> Unit,
    viewModel: SearchViewModel = hiltViewModel(),
) {
    var mode by rememberSaveable { mutableIntStateOf(MODE_SEARCH) }
    Box(Modifier.fillMaxSize()) {
        if (mode == MODE_SEARCH) {
            SearchTab(viewModel, onOpenPage, mode) { mode = it }
        } else {
            AssistantTab(onOpenPage, mode) { mode = it }
        }
    }
}

@Composable
private fun AssistantTab(onOpenPage: (String) -> Unit, mode: Int, onMode: (Int) -> Unit) {
    val viewModel: AssistantViewModel = hiltViewModel()
    val state by viewModel.state.collectAsStateWithLifecycle()
    AssistantPanel(
        state = state,
        apiBase = viewModel.apiBase,
        tokenProvider = viewModel::accessToken,
        onInputChange = viewModel::onInputChange,
        onSend = viewModel::send,
        onStop = viewModel::stop,
        onRegenerate = viewModel::regenerate,
        onOpenPage = onOpenPage,
        modifier = Modifier.fillMaxSize(),
        inputToolbar = { ModeChips(mode, onMode) },
    )
}

@Composable
private fun SearchTab(viewModel: SearchViewModel, onOpenPage: (String) -> Unit, mode: Int, onMode: (Int) -> Unit) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val history by viewModel.history.collectAsStateWithLifecycle()
    val keyboard = LocalSoftwareKeyboardController.current
    var showHistory by rememberSaveable { mutableStateOf(false) }
    var confirmClear by remember { mutableStateOf(false) }
    val submit = {
        keyboard?.hide()
        viewModel.submit()
    }
    Box(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().imePadding()) {
            state.degraded?.let {
                Text(
                    "检索降级：$it",
                    modifier = Modifier.padding(horizontal = 16.dp),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }
            state.error?.let {
                Text(
                    it,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 8.dp, end = 8.dp, top = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(
                    onClick = { showHistory = true },
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                ) {
                    HistoryIcon(16.dp, MaterialTheme.colorScheme.onSurfaceVariant)
                    Spacer(Modifier.width(6.dp))
                    Text("历史", style = MaterialTheme.typography.labelMedium)
                }
            }

            Box(Modifier.weight(1f)) {
                when {
                    state.searching && state.items.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator()
                    }
                    !state.searched -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text("输入关键词开始搜索", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    state.searched && state.items.isEmpty() && !state.searching -> Box(
                        Modifier.fillMaxSize(),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text("没有找到相关内容", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    else -> LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        items(state.items, key = { it.pageId }) { hit ->
                            HitCard(hit) { onOpenPage(hit.pageId) }
                        }
                        if (state.hasMore) {
                            item {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.Center,
                                ) {
                                    TextButton(onClick = viewModel::loadMore, enabled = !state.loadingMore) {
                                        Text(if (state.loadingMore) "加载中…" else "加载更多")
                                    }
                                }
                            }
                        }
                    }
                }
            }

            KhInputBar(
                value = state.query,
                onValueChange = viewModel::onQueryChange,
                placeholder = "输入关键词搜索知识库",
                actionIcon = Icons.Filled.Search,
                actionDescription = "搜索",
                onAction = submit,
                actionEnabled = state.query.isNotBlank() && !state.searching,
                maxLines = 1,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { submit() }),
                toolbar = { ModeChips(mode, onMode) },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 10.dp),
            )
        }

        AnimatedVisibility(
            visible = showHistory,
            enter = fadeIn(),
            exit = fadeOut(),
            modifier = Modifier.matchParentSize(),
        ) {
            Box(
                Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.35f))
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                    ) { showHistory = false },
            )
        }
        AnimatedVisibility(
            visible = showHistory,
            enter = slideInHorizontally(initialOffsetX = { -it }),
            exit = slideOutHorizontally(targetOffsetX = { -it }),
            modifier = Modifier.align(Alignment.CenterStart),
        ) {
            HistoryPanel(
                entries = history,
                onPick = { query ->
                    showHistory = false
                    keyboard?.hide()
                    viewModel.applyHistory(query)
                },
                onDelete = viewModel::removeHistory,
                onClear = { confirmClear = true },
                onClose = { showHistory = false },
            )
        }
    }

    if (confirmClear) {
        AlertDialog(
            onDismissRequest = { confirmClear = false },
            title = { Text("清空搜索历史") },
            text = { Text("将删除全部本地搜索记录，确定继续？") },
            confirmButton = {
                TextButton(onClick = {
                    confirmClear = false
                    viewModel.clearHistory()
                }) { Text("清空") }
            },
            dismissButton = {
                TextButton(onClick = { confirmClear = false }) { Text("取消") }
            },
        )
    }
}

@Composable
private fun ModeChips(mode: Int, onMode: (Int) -> Unit) {
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        FilterChip(
            selected = mode == MODE_SEARCH,
            onClick = { onMode(MODE_SEARCH) },
            label = { Text("搜索", style = MaterialTheme.typography.labelMedium) },
            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null, modifier = Modifier.size(14.dp)) },
        )
        FilterChip(
            selected = mode == MODE_AI,
            onClick = { onMode(MODE_AI) },
            label = { Text("问 AI", style = MaterialTheme.typography.labelMedium) },
            leadingIcon = { SparkleIcon(14.dp, MaterialTheme.colorScheme.onSurfaceVariant) },
        )
    }
}

@Composable
private fun SparkleIcon(size: Dp, color: Color) {
    Canvas(Modifier.size(size)) {
        val cx = this.size.width / 2f
        val cy = this.size.height / 2f
        val r = this.size.minDimension / 2f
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

@Composable
private fun HistoryIcon(size: Dp, color: Color) {
    Canvas(Modifier.size(size)) {
        val stroke = 1.6.dp.toPx()
        val cx = this.size.width / 2f
        val cy = this.size.height / 2f
        val r = this.size.minDimension / 2f - stroke / 2
        drawCircle(color, radius = r, style = Stroke(width = stroke))
        drawLine(color, Offset(cx, cy), Offset(cx, cy - r * 0.55f), stroke, StrokeCap.Round)
        drawLine(color, Offset(cx, cy), Offset(cx + r * 0.45f, cy), stroke, StrokeCap.Round)
    }
}

@Composable
private fun HistoryPanel(
    entries: List<SearchHistoryEntry>,
    onPick: (String) -> Unit,
    onDelete: (String) -> Unit,
    onClear: () -> Unit,
    onClose: () -> Unit,
) {
    Surface(
        modifier = Modifier
            .fillMaxHeight()
            .width(300.dp),
        shape = RoundedCornerShape(topEnd = 20.dp, bottomEnd = 20.dp),
        color = MaterialTheme.colorScheme.surface,
        tonalElevation = 4.dp,
        shadowElevation = 8.dp,
    ) {
        Column(Modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("搜索历史", style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.weight(1f))
                TextButton(onClick = onClear, enabled = entries.isNotEmpty()) { Text("清空") }
                IconButton(onClick = onClose) {
                    Icon(Icons.Filled.Close, contentDescription = "收起", modifier = Modifier.size(20.dp))
                }
            }
            Text(
                "仅保存在本机；保留时长与关闭记录见 设置 → 搜索历史",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.size(8.dp))
            HorizontalDivider()
            if (entries.isEmpty()) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text("暂无搜索历史", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            } else {
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 6.dp)) {
                    items(entries, key = { it.query }) { entry ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { onPick(entry.query) }
                                .padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(
                                    entry.query,
                                    style = MaterialTheme.typography.bodyMedium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    historyTime(entry.at),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            IconButton(onClick = { onDelete(entry.query) }, modifier = Modifier.size(32.dp)) {
                                Icon(
                                    Icons.Filled.Close,
                                    contentDescription = "删除该记录",
                                    modifier = Modifier.size(16.dp),
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

private val timeFmt = DateTimeFormatter.ofPattern("HH:mm")
private val dateFmt = DateTimeFormatter.ofPattern("M月d日")

private fun historyTime(at: Long): String {
    val zone = ZoneId.systemDefault()
    val time = Instant.ofEpochMilli(at).atZone(zone)
    val today = LocalDate.now(zone)
    return when {
        time.toLocalDate() == today -> time.format(timeFmt)
        time.toLocalDate() == today.minusDays(1) -> "昨天 ${time.format(timeFmt)}"
        else -> time.format(dateFmt)
    }
}

@Composable
private fun HitCard(hit: SearchHit, onClick: () -> Unit) {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick),
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
    ) {
        Column(Modifier.padding(horizontal = 14.dp, vertical = 12.dp)) {
            Text(
                hit.title.ifBlank { "未命名" },
                style = MaterialTheme.typography.titleSmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (hit.snippet.isNotBlank()) {
                Spacer(Modifier.size(4.dp))
                Text(
                    hit.snippet,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.size(4.dp))
            Text(
                pageTypeLabel(hit.type),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.primary,
            )
        }
    }
}
