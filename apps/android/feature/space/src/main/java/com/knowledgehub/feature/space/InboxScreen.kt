package com.knowledgehub.feature.space

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.List
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.knowledgehub.core.ui.relativeTime
import java.util.Locale

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun InboxRoute(
    onBack: () -> Unit,
    onOpenPage: (String) -> Unit,
    onOpenRecycleBin: () -> Unit,
    refreshKey: Int = 0,
    viewModel: InboxViewModel = hiltViewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val context = LocalContext.current
    var resumedOnce by remember { mutableStateOf(false) }
    var actionEntry by remember { mutableStateOf<InboxEntry?>(null) }
    var pendingDelete by remember { mutableStateOf<Set<String>?>(null) }

    // 从详情页返回时刷新（首次进入由 init 负责，避免重复拉取）。
    // 通知权限被拒时没有可用的后台停止入口，退到后台就收尾；否则前台服务继续录。
    LifecycleResumeEffect(Unit) {
        if (resumedOnce) viewModel.refresh() else resumedOnce = true
        onPauseOrDispose { viewModel.onScreenPause() }
    }

    // 回收站返回：组合被重建时 resumedOnce 会重置，靠这个序号补拉一次时间线。
    LaunchedEffect(refreshKey) {
        if (refreshKey > 0) viewModel.refresh()
    }

    val leave: () -> Unit = {
        if (state.recording) viewModel.stopRecording()
        onBack()
    }
    BackHandler(enabled = state.recording) { leave() }
    BackHandler(enabled = state.selecting) { viewModel.cancelSelect() }

    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        viewModel.addFiles(uris)
    }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        viewModel.onCameraResult(ok)
    }
    val permissions = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        val audio = result[Manifest.permission.RECORD_AUDIO]
            ?: (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED)
        if (!audio) {
            Toast.makeText(context, "需要麦克风权限才能录音", Toast.LENGTH_SHORT).show()
            return@rememberLauncherForActivityResult
        }
        val notifications = notificationsGranted(context) ||
            result[Manifest.permission.POST_NOTIFICATIONS] == true
        if (!notifications) {
            Toast.makeText(context, "未授予通知权限，退到后台时录音会停止", Toast.LENGTH_SHORT).show()
        }
        viewModel.startRecording(backgroundAllowed = notifications)
    }
    val onRecord: () -> Unit = {
        val audioGranted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        val canBackground = notificationsGranted(context)
        when {
            state.recording -> viewModel.stopRecording()
            audioGranted && canBackground -> viewModel.startRecording(backgroundAllowed = true)
            else -> {
                val requested = buildList {
                    if (!audioGranted) add(Manifest.permission.RECORD_AUDIO)
                    if (Build.VERSION.SDK_INT >= 33 && !canBackground) {
                        add(Manifest.permission.POST_NOTIFICATIONS)
                    }
                }
                if (requested.isEmpty()) {
                    viewModel.startRecording(backgroundAllowed = false)
                } else {
                    permissions.launch(requested.toTypedArray())
                }
            }
        }
    }

    LaunchedEffect(state.message) {
        val message = state.message ?: return@LaunchedEffect
        snackbar.showSnackbar(message)
        viewModel.consumeMessage()
    }

    Scaffold(
        topBar = {
            if (state.selecting) {
                val visible = state.filtered().map { it.page.id }
                val allSelected = visible.isNotEmpty() && state.selected.containsAll(visible)
                TopAppBar(
                    title = {
                        Text(
                            if (state.selected.isEmpty()) "选择条目"
                            else "已选 ${state.selected.size} 条",
                        )
                    },
                    navigationIcon = {
                        IconButton(onClick = viewModel::cancelSelect) {
                            Icon(Icons.Filled.Close, contentDescription = "取消多选")
                        }
                    },
                    actions = {
                        TextButton(onClick = viewModel::toggleSelectAll) {
                            Text(if (allSelected) "取消全选" else "全选")
                        }
                        TextButton(
                            onClick = { pendingDelete = state.selected },
                            enabled = state.selected.isNotEmpty() && !state.deleting,
                        ) {
                            if (state.deleting) {
                                CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
                            } else {
                                Text("删除", color = MaterialTheme.colorScheme.error)
                            }
                        }
                    },
                )
            }
        },
        snackbarHost = { SnackbarHost(snackbar) },
    ) { insets ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(insets)
                .imePadding(),
        ) {
            LazyRow(
                modifier = Modifier.padding(vertical = 4.dp),
                contentPadding = PaddingValues(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(InboxFilter.entries.toList()) { filter ->
                    FilterChip(
                        selected = state.filter == filter,
                        onClick = { viewModel.selectFilter(filter) },
                        label = {},
                        leadingIcon = { FilterChipIcon(filter) },
                    )
                }
                item(key = "recycle-bin") {
                    FilterChip(
                        selected = false,
                        onClick = onOpenRecycleBin,
                        label = {},
                        leadingIcon = {
                            Icon(
                                Icons.Filled.Delete,
                                contentDescription = "回收站",
                                modifier = Modifier.size(18.dp),
                            )
                        },
                    )
                }
            }
            Box(Modifier.weight(1f)) {
                when {
                    state.loading && state.items.isEmpty() -> Box(
                        Modifier.fillMaxSize(),
                        contentAlignment = Alignment.Center,
                    ) { CircularProgressIndicator() }

                    state.error != null && state.items.isEmpty() && state.pending.isEmpty() -> Box(
                        Modifier.fillMaxWidth().padding(24.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Text(state.error.orEmpty(), color = MaterialTheme.colorScheme.error)
                            TextButton(onClick = viewModel::refresh) { Text("重试") }
                        }
                    }

                    else -> Timeline(
                        state = state,
                        onLoadMore = viewModel::loadMore,
                        onTap = { entry ->
                            if (entry.isPending) actionEntry = entry else onOpenPage(entry.page.id)
                        },
                        onLongPress = { actionEntry = it },
                        onToggle = viewModel::toggleSelected,
                    )
                }
            }
            CaptureStatus(state, onRetryAll = viewModel::retryAllFailed)
            InboxBottomBar(
                text = state.text,
                busy = state.busy,
                sending = state.sending,
                uploading = state.uploading,
                recording = state.recording,
                recordingUpload = state.recordingUpload,
                onTextChange = viewModel::onTextChange,
                onSubmit = viewModel::submitText,
                onRecord = onRecord,
                onPickFiles = { files.launch(arrayOf("*/*")) },
                onTakePhoto = { camera.launch(viewModel.newCameraUri()) },
            )
        }
    }

    actionEntry?.let { entry ->
        val sheetState = rememberModalBottomSheetState()
        ModalBottomSheet(
            onDismissRequest = { actionEntry = null },
            sheetState = sheetState,
        ) {
            Column(Modifier.fillMaxWidth()) {
                if (!entry.isPending) {
                    SheetAction("打开") {
                        actionEntry = null
                        onOpenPage(entry.page.id)
                    }
                    HorizontalDivider()
                }
                if (entry.isFailed && entry.outboxId != null) {
                    val outboxId = entry.outboxId
                    SheetAction("立即重试") {
                        viewModel.retryOutbox(outboxId)
                        actionEntry = null
                    }
                    HorizontalDivider()
                }
                SheetAction("多选") {
                    viewModel.startSelecting(entry.page.id)
                    actionEntry = null
                }
                HorizontalDivider()
                SheetAction("删除", danger = true) {
                    pendingDelete = setOf(entry.page.id)
                    actionEntry = null
                }
                Spacer(Modifier.size(12.dp))
            }
        }
    }

    pendingDelete?.let { ids ->
        val local = ids.count { it.startsWith(InboxLogic.OUTBOX_PREFIX) }
        val server = ids.size - local
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text("删除 ${ids.size} 条内容？") },
            text = {
                Text(
                    buildString {
                        if (server > 0) append("服务端内容将移入回收站，可在回收站恢复。")
                        if (server > 0 && local > 0) append("\n")
                        if (local > 0) append("未上传的 $local 条仅存于本机，删除后无法恢复。")
                    },
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    viewModel.deleteEntries(ids)
                    pendingDelete = null
                }) {
                    Text("删除", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) { Text("取消") }
            },
        )
    }

    if (state.shortPending) {
        AlertDialog(
            onDismissRequest = viewModel::discardShortRecording,
            title = { Text("录音太短") },
            text = {
                Text("这段录音只有 ${state.shortSeconds} 秒，还要保存吗？")
            },
            confirmButton = {
                TextButton(onClick = viewModel::keepShortRecording) { Text("保存") }
            },
            dismissButton = {
                TextButton(onClick = viewModel::discardShortRecording) { Text("放弃") }
            },
        )
    }
}

@Composable
private fun SheetAction(text: String, danger: Boolean = false, onClick: () -> Unit) {
    Text(
        text,
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(vertical = 16.dp),
        textAlign = TextAlign.Center,
        style = MaterialTheme.typography.bodyLarge,
        color = if (danger) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface,
    )
}

@Composable
private fun CaptureStatus(state: InboxUiState, onRetryAll: () -> Unit) {
    if (state.recording) {
        Text(
            "● 正在录音 " + recordClock(state.recordSeconds) + " · 点麦克风停止",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 2.dp),
        )
    } else if (state.recordingUpload) {
        Text(
            "正在保存录音…",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 2.dp),
        )
    }
    if (state.uploading) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp)) {
            LinearProgressIndicator(
                progress = { state.uploadProgress },
                modifier = Modifier.fillMaxWidth(),
            )
            Text(
                "正在上传 ${(state.uploadDone + 1).coerceAtMost(state.uploadTotal)}/${state.uploadTotal}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
    if (state.pendingCount > 0 || state.failedCount > 0) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                buildString {
                    if (state.pendingCount > 0) append("待上传 ${state.pendingCount} 条")
                    if (state.failedCount > 0) {
                        if (isNotEmpty()) append(" · ")
                        append("失败 ${state.failedCount} 条")
                    }
                },
                style = MaterialTheme.typography.bodySmall,
                color = if (state.failedCount > 0) MaterialTheme.colorScheme.error
                else MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.weight(1f),
            )
            if (state.failedCount > 0) {
                TextButton(onClick = onRetryAll) { Text("全部重试", style = MaterialTheme.typography.bodySmall) }
            }
        }
    }
}

@Composable
private fun InboxBottomBar(
    text: String,
    busy: Boolean,
    sending: Boolean,
    uploading: Boolean,
    recording: Boolean,
    recordingUpload: Boolean,
    onTextChange: (String) -> Unit,
    onSubmit: () -> Unit,
    onRecord: () -> Unit,
    onPickFiles: () -> Unit,
    onTakePhoto: () -> Unit,
) {
    Surface(tonalElevation = 3.dp) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(
                onClick = onRecord,
                enabled = !sending && !uploading && !recordingUpload,
            ) {
                Icon(
                    painterResource(R.drawable.ic_mic),
                    contentDescription = if (recording) "停止录音" else "录音",
                    tint = if (recording) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
                )
            }
            OutlinedTextField(
                value = text,
                onValueChange = onTextChange,
                modifier = Modifier.weight(1f),
                enabled = !busy,
                maxLines = 4,
                shape = RoundedCornerShape(24.dp),
                textStyle = MaterialTheme.typography.bodyMedium,
                placeholder = {
                    Text(
                        "记点什么，或粘贴链接…",
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
            )
            IconButton(onClick = onTakePhoto, enabled = !busy) {
                Icon(painterResource(R.drawable.ic_photo_camera), contentDescription = "拍照")
            }
            IconButton(onClick = onPickFiles, enabled = !busy) {
                Icon(painterResource(R.drawable.ic_attach_file), contentDescription = "上传文件")
            }
            FilledIconButton(
                onClick = onSubmit,
                enabled = text.isNotBlank() && !busy,
                modifier = Modifier.size(44.dp),
            ) {
                if (sending) {
                    CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(20.dp))
                } else {
                    Icon(
                        Icons.AutoMirrored.Filled.Send,
                        contentDescription = "发送",
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun Timeline(
    state: InboxUiState,
    onLoadMore: () -> Unit,
    onTap: (InboxEntry) -> Unit,
    onLongPress: (InboxEntry) -> Unit,
    onToggle: (String) -> Unit,
) {
    val groups = remember(state.items, state.pending, state.filter) { state.grouped() }
    if (state.items.isEmpty() && state.pending.isEmpty()) {
        Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
            Text(
                "还没有内容，随手记一条吧",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        return
    }
    val listState = rememberLazyListState()
    // 聊天式时间线：最新一条在底部，首次进入与新条目到达时滚到底；往上翻页不跳。
    val newestId = groups.lastOrNull()?.second?.lastOrNull()?.page?.id
    LaunchedEffect(newestId) {
        if (newestId == null) return@LaunchedEffect
        val lastIndex = (if (state.hasMore) 1 else 0) + groups.sumOf { 1 + it.second.size } - 1
        listState.scrollToItem(lastIndex)
    }
    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (state.hasMore) {
            item(key = "more") {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(12.dp),
                    horizontalArrangement = Arrangement.Center,
                ) {
                    if (state.loadingMore) {
                        CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(22.dp))
                    } else {
                        OutlinedButton(onClick = onLoadMore) { Text("加载更早") }
                    }
                }
            }
        }
        if (groups.isEmpty()) {
            item(key = "filtered-empty") {
                Text(
                    "当前筛选下暂无内容",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(vertical = 16.dp),
                )
            }
        }
        groups.forEach { (day, entries) ->
            item(key = "day-$day") {
                Text(
                    InboxLogic.dayLabel(day),
                    style = MaterialTheme.typography.titleSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 8.dp),
                )
            }
            items(entries, key = { it.page.id }) { entry ->
                InboxRow(
                    entry = entry,
                    selecting = state.selecting,
                    selected = entry.page.id in state.selected,
                    onClick = {
                        if (state.selecting) onToggle(entry.page.id) else onTap(entry)
                    },
                    onLongClick = {
                        if (state.selecting) onToggle(entry.page.id) else onLongPress(entry)
                    },
                )
            }
        }
    }
}

@Composable
private fun FilterChipIcon(filter: InboxFilter) {
    val desc = filter.label
    when (filter) {
        InboxFilter.IMAGE -> Icon(
            painterResource(R.drawable.ic_image),
            contentDescription = desc,
            modifier = Modifier.size(18.dp),
        )
        InboxFilter.FILE -> Icon(
            painterResource(R.drawable.ic_attach_file),
            contentDescription = desc,
            modifier = Modifier.size(18.dp),
        )
        else -> Icon(filterVector(filter), contentDescription = desc, modifier = Modifier.size(18.dp))
    }
}

private fun filterVector(filter: InboxFilter): ImageVector = when (filter) {
    InboxFilter.WEB -> Icons.Filled.Share
    InboxFilter.NOTE -> Icons.Filled.Edit
    InboxFilter.ALL -> Icons.Filled.Menu
    else -> Icons.Filled.List
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun InboxRow(
    entry: InboxEntry,
    selecting: Boolean,
    selected: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val page = entry.page
    val filter = InboxLogic.filterOf(page)
    val icon: ImageVector = when (filter) {
        InboxFilter.WEB -> Icons.Filled.Share
        InboxFilter.IMAGE -> Icons.Filled.Add
        InboxFilter.FILE -> Icons.Filled.List
        else -> Icons.Filled.Edit
    }
    val status = when {
        entry.isFailed -> "上传失败：${entry.outboxError ?: "未知原因"}"
        entry.isSending -> "正在上传…"
        entry.isPending -> "待上传"
        else -> null
    }
    val detail = listOfNotNull(
        status ?: filter.label,
        page.filename?.takeIf { it.isNotBlank() && it != page.title },
        InboxLogic.timeLabel(page.createdAt).takeIf { it.isNotBlank() },
    ).joinToString(" · ")
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .combinedClickable(onClick = onClick, onLongClick = onLongClick),
        color = MaterialTheme.colorScheme.surfaceVariant,
        shape = RoundedCornerShape(14.dp),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (selecting) {
                Checkbox(checked = selected, onCheckedChange = null)
                Spacer(Modifier.size(8.dp))
            } else {
                Icon(
                    icon,
                    contentDescription = null,
                    tint = if (entry.isFailed) MaterialTheme.colorScheme.error
                    else MaterialTheme.colorScheme.primary,
                )
                Spacer(Modifier.size(12.dp))
            }
            Column(Modifier.weight(1f)) {
                Text(
                    InboxLogic.displayTitle(page),
                    style = MaterialTheme.typography.bodyLarge,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    if (detail.isBlank()) relativeTime(page.createdAt) else detail,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (entry.isFailed) MaterialTheme.colorScheme.error
                    else MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (!selecting) {
                Icon(Icons.Filled.KeyboardArrowRight, contentDescription = null)
            }
        }
    }
}

private fun notificationsGranted(context: Context): Boolean =
    Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
        PackageManager.PERMISSION_GRANTED

private fun recordClock(seconds: Int): String =
    String.format(Locale.CHINA, "%02d:%02d", seconds / 60, seconds % 60)
