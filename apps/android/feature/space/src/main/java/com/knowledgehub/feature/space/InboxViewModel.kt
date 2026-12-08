package com.knowledgehub.feature.space

import android.content.Context
import android.net.Uri
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.data.AudioRecorder
import com.knowledgehub.core.data.InboxOutboxRepository
import com.knowledgehub.core.data.InboxShareBus
import com.knowledgehub.core.data.LocalUpload
import com.knowledgehub.core.data.OutboxFlushResult
import com.knowledgehub.core.data.OutboxItem
import com.knowledgehub.core.data.OutboxLogic
import com.knowledgehub.core.data.PageRepository
import com.knowledgehub.core.data.UploadRepository
import com.knowledgehub.core.datastore.AppPreferences
import com.knowledgehub.core.model.PageSummary
import com.knowledgehub.core.network.ApiException
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.File
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import javax.inject.Inject

/** 时间线条目：服务端页面 + 可选的本地待传队列信息。 */
data class InboxEntry(
    val page: PageSummary,
    val outboxId: String? = null,
    val outboxState: String? = null,
    val outboxError: String? = null,
) {
    val isPending: Boolean get() = outboxId != null
    val isFailed: Boolean get() = outboxState == OutboxLogic.STATE_FAILED
    val isSending: Boolean get() = outboxState == OutboxLogic.STATE_SENDING
}

data class InboxUiState(
    val loading: Boolean = true,
    val text: String = "",
    val sending: Boolean = false,
    val uploading: Boolean = false,
    val uploadDone: Int = 0,
    val uploadTotal: Int = 0,
    val uploadProgress: Float = 0f,
    val recording: Boolean = false,
    val recordSeconds: Int = 0,
    val recordingUpload: Boolean = false,
    val shortPending: Boolean = false,
    val shortSeconds: Int = 0,
    val items: List<PageSummary> = emptyList(),
    val pending: List<InboxEntry> = emptyList(),
    val cursor: String? = null,
    val hasMore: Boolean = false,
    val loadingMore: Boolean = false,
    val filter: InboxFilter = InboxFilter.ALL,
    val message: String? = null,
    val error: String? = null,
    val selecting: Boolean = false,
    val selected: Set<String> = emptySet(),
    val deleting: Boolean = false,
) {
    val busy: Boolean get() = sending || uploading || recording || recordingUpload || deleting
    val pendingCount: Int get() = pending.count { !it.isFailed }
    val failedCount: Int get() = pending.count { it.isFailed }

    fun entries(): List<InboxEntry> =
        (items.map { InboxEntry(it) } + pending).sortedBy { InboxLogic.instantOf(it.page.createdAt) }

    fun filtered(): List<InboxEntry> = entries().filter { InboxLogic.matches(it.page, filter) }

    fun grouped(): List<Pair<LocalDate, List<InboxEntry>>> = filtered()
        .groupBy { InboxLogic.localDate(it.page.createdAt) ?: LocalDate.MIN }
        .toList()
}

@HiltViewModel
class InboxViewModel @Inject constructor(
    private val pages: PageRepository,
    private val uploads: UploadRepository,
    private val prefs: AppPreferences,
    private val shareBus: InboxShareBus,
    private val audioRecorder: AudioRecorder,
    private val outbox: InboxOutboxRepository,
    @ApplicationContext private val context: Context,
) : ViewModel() {

    private val _state = MutableStateFlow(InboxUiState())
    val state: StateFlow<InboxUiState> = _state.asStateFlow()

    private var spaceId: String? = null
    private var timelineJob: Job? = null
    private var backgroundAllowed = true
    private var pendingPauseStop = false
    private var lastRecordingFinished = 0L

    private var pendingCameraUri: Uri? = null
    private var pendingCameraFile: File? = null

    init {
        viewModelScope.launch {
            audioRecorder.state.collect { rs ->
                _state.update {
                    it.copy(
                        recording = rs.recording,
                        recordSeconds = rs.seconds,
                        recordingUpload = rs.uploading,
                        shortPending = rs.shortPending,
                        shortSeconds = rs.shortSeconds,
                        message = rs.message ?: it.message,
                    )
                }
                if (rs.finishedAt > lastRecordingFinished) {
                    lastRecordingFinished = rs.finishedAt
                    refresh()
                    processShare()
                }
                if (rs.recording && pendingPauseStop) {
                    // 权限被拒且在开麦前的窗口里已退到后台：一开录就收尾，避免静音录制。
                    pendingPauseStop = false
                    audioRecorder.stop()
                }
            }
        }
        viewModelScope.launch {
            outbox.pendingFlow().collect { rows ->
                _state.update { st ->
                    val live = rows.mapTo(HashSet()) { InboxLogic.OUTBOX_PREFIX + it.id }
                    val stale = st.selected.filter { it.startsWith(InboxLogic.OUTBOX_PREFIX) && it !in live }
                    st.copy(pending = rows.map(::entryOf), selected = st.selected - stale.toSet())
                }
            }
        }
        viewModelScope.launch {
            val cached = runCatching { prefs.inboxSpaceId() }.getOrNull()
            if (cached != null) {
                spaceId = cached
                loadTimeline()
            }
            try {
                val id = pages.ensureInbox().id
                runCatching { prefs.inboxSpaceId(id) }
                if (id != cached) {
                    spaceId = id
                    loadTimeline()
                }
                processShare()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                offlineFallback(e.message)
            } catch (e: Exception) {
                offlineFallback(e.message ?: "随手贴空间初始化失败")
            }
        }
        viewModelScope.launch {
            shareBus.pending.filterNotNull().collect { processShare() }
        }
    }

    override fun onCleared() {
        // 录音与上传归 AudioRecorder 所有，页面销毁不打断。
        pendingCameraFile?.delete()
        pendingCameraFile = null
        pendingCameraUri = null
        super.onCleared()
    }

    fun onTextChange(value: String) {
        _state.update { it.copy(text = value) }
    }

    fun selectFilter(filter: InboxFilter) {
        _state.update { it.copy(filter = filter) }
    }

    fun consumeMessage() {
        audioRecorder.consumeMessage()
        _state.update { it.copy(message = null) }
    }

    /** 进入页面/回前台：先补传队列，再拉服务端时间线。 */
    fun refresh() {
        outbox.requestFlush()
        loadTimeline()
    }

    private fun loadTimeline() {
        val sid = spaceId ?: return
        timelineJob?.cancel()
        timelineJob = viewModelScope.launch {
            _state.update { it.copy(loading = it.items.isEmpty(), loadingMore = false, error = null) }
            try {
                val slice = pages.inboxSlice(sid)
                _state.update {
                    it.copy(
                        loading = false,
                        items = slice.items,
                        cursor = slice.nextCursor,
                        hasMore = slice.hasMore,
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.update {
                    if (it.items.isEmpty()) it.copy(loading = false, error = e.message)
                    else it.copy(loading = false, message = "刷新失败：${e.message}")
                }
            } catch (e: Exception) {
                _state.update {
                    if (it.items.isEmpty()) it.copy(loading = false, error = e.message ?: "加载失败")
                    else it.copy(loading = false, message = e.message ?: "刷新失败")
                }
            }
        }
    }

    fun loadMore() {
        val sid = spaceId ?: return
        val cursor = _state.value.cursor ?: return
        if (_state.value.loadingMore || timelineJob?.isActive == true) return
        _state.update { it.copy(loadingMore = true) }
        timelineJob = viewModelScope.launch {
            try {
                val slice = pages.inboxSlice(sid, cursor)
                _state.update { st ->
                    val seen = st.items.mapTo(HashSet()) { it.id }
                    st.copy(
                        loadingMore = false,
                        items = st.items + slice.items.filter { it.id !in seen },
                        cursor = slice.nextCursor,
                        hasMore = slice.hasMore,
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loadingMore = false, message = "加载更多失败：${e.message}") }
            }
        }
    }

    fun submitText() {
        val text = _state.value.text.trim()
        if (text.isEmpty() || _state.value.busy) return
        if (prefs.user == null) {
            _state.update { it.copy(message = "请先登录") }
            return
        }
        _state.update { it.copy(sending = true, error = null) }
        viewModelScope.launch {
            try {
                enqueueText(text)
                _state.update { it.copy(text = "") }
                val result = outbox.flush()
                _state.update { it.copy(message = resultMessage(result, "已记下")) }
                if (result.uploaded > 0) loadTimeline()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = e.message ?: "暂存失败") }
            } finally {
                _state.update { it.copy(sending = false) }
            }
            processShare()
        }
    }

    fun addFiles(uris: List<Uri>) {
        addFilesInternal(uris, "已贴入 {n} 个文件")
    }

    fun addPhoto(uri: Uri, file: File? = null) {
        addFilesInternal(listOf(uri), "已保存照片，正在后台识别", file?.let { listOf(it) }.orEmpty())
    }

    private fun addFilesInternal(
        uris: List<Uri>,
        successTemplate: String,
        cleanup: List<File> = emptyList(),
    ) {
        if (uris.isEmpty() || _state.value.busy) return
        if (prefs.user == null) {
            _state.update { it.copy(message = "请先登录") }
            return
        }
        val locals = uris.mapNotNull { localOf(it) }
        if (locals.isEmpty()) {
            _state.update { it.copy(message = "无法读取所选文件") }
            return
        }
        viewModelScope.launch {
            _state.update {
                it.copy(uploading = true, uploadDone = 0, uploadTotal = locals.size, uploadProgress = 0f, error = null)
            }
            try {
                val queued = enqueueLocals(locals)
                if (queued == 0) {
                    _state.update { it.copy(message = "文件暂存失败") }
                    return@launch
                }
                cleanup.forEach { runCatching { it.delete() } }
                val result = outbox.flush { index, total, fraction ->
                    _state.update { it.copy(uploadDone = index, uploadTotal = total, uploadProgress = fraction) }
                }
                _state.update { it.copy(message = queuedMessage(queued, successTemplate, result)) }
                if (result.uploaded > 0) loadTimeline()
            } finally {
                _state.update { it.copy(uploading = false, uploadProgress = 0f) }
            }
            processShare()
        }
    }

    /**
     * 录音交给应用级 AudioRecorder 与前台服务：先让服务进入前台再开麦。
     * backgroundAllowed=false（通知权限被拒）时，页面退到后台会停止录音。
     */
    fun startRecording(backgroundAllowed: Boolean = true) {
        val current = _state.value
        if (current.recording || current.recordingUpload) return
        if (current.sending || current.uploading) {
            _state.update { it.copy(message = "正在上传，请稍后再录音") }
            return
        }
        val sid = spaceId
        if (sid == null) {
            _state.update { it.copy(message = "首次使用请先联网初始化随手贴") }
            return
        }
        this.backgroundAllowed = backgroundAllowed
        pendingPauseStop = false
        try {
            RecordingService.start(context, sid)
        } catch (e: Exception) {
            _state.update { it.copy(message = "无法开始录音：${e.message ?: "前台服务不可用"}") }
        }
    }

    fun stopRecording() {
        audioRecorder.stop()
    }

    fun keepShortRecording() {
        audioRecorder.keepShort()
    }

    fun discardShortRecording() {
        audioRecorder.discardShort()
    }

    /** 通知权限被拒时没有可用的后台停止入口，退后台就收尾，避免静音录制。 */
    fun onScreenPause() {
        if (backgroundAllowed) return
        if (_state.value.recording) {
            stopRecording()
        } else {
            pendingPauseStop = true
        }
    }

    fun newCameraUri(): Uri {
        val dir = File(context.cacheDir, "inbox").apply { mkdirs() }
        val file = File(dir, InboxLogic.photoName(LocalDateTime.now()))
        pendingCameraFile?.delete()
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        pendingCameraFile = file
        pendingCameraUri = uri
        return uri
    }

    fun onCameraResult(success: Boolean) {
        val uri = pendingCameraUri
        val file = pendingCameraFile
        pendingCameraUri = null
        pendingCameraFile = null
        if (!success || uri == null || file == null || !file.exists() || file.length() == 0L) {
            file?.delete()
            if (!success) return
            _state.update { it.copy(message = "拍照失败，未获取到照片") }
            return
        }
        addPhoto(uri, file)
    }

    fun retryOutbox(id: String) {
        viewModelScope.launch { runCatching { outbox.retry(id) } }
    }

    fun deleteOutbox(id: String) {
        viewModelScope.launch { runCatching { outbox.deleteItem(id) } }
    }

    fun startSelecting(initial: String? = null) {
        _state.update { it.copy(selecting = true, selected = setOfNotNull(initial)) }
    }

    fun toggleSelected(pageId: String) {
        _state.update {
            it.copy(selected = if (pageId in it.selected) it.selected - pageId else it.selected + pageId)
        }
    }

    /** 全选/取消全选都以当前筛选下可见的条目为范围。 */
    fun toggleSelectAll() {
        _state.update { st ->
            val visible = st.filtered().mapTo(HashSet()) { it.page.id }
            val next = if (visible.isNotEmpty() && st.selected.containsAll(visible)) {
                st.selected - visible
            } else {
                st.selected + visible
            }
            st.copy(selected = next)
        }
    }

    fun cancelSelect() {
        _state.update { it.copy(selecting = false, selected = emptySet()) }
    }

    fun deleteSelection() {
        deleteEntries(_state.value.selected)
    }

    /** 待传条目只删本地队列；服务端条目走回收站（软删除，可恢复）。 */
    fun deleteEntries(pageIds: Set<String>) {
        if (pageIds.isEmpty() || _state.value.deleting) return
        val (outboxIds, serverIds) = InboxLogic.splitDeleteTargets(pageIds)
        viewModelScope.launch {
            _state.update { it.copy(deleting = true) }
            try {
                outboxIds.forEach { id -> runCatching { outbox.deleteItem(id) } }
                var serverError: String? = null
                if (serverIds.isNotEmpty()) {
                    val sid = spaceId
                    if (sid == null) {
                        serverError = "服务端条目已保留，请联网后重试"
                    } else {
                        try {
                            pages.deletePages(sid, serverIds)
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            serverError = "服务端条目未删除：${e.message ?: "网络异常"}"
                        }
                    }
                }
                val removedLocal = pageIds.size - serverIds.size
                _state.update { st ->
                    st.copy(
                        items = if (serverError == null) st.items.filterNot { it.id in serverIds.toSet() } else st.items,
                        selecting = serverError != null && st.selecting,
                        selected = if (serverError != null) st.selected - (pageIds - serverIds.toSet()) else emptySet(),
                        message = when {
                            serverError != null && removedLocal > 0 -> "已删除 $removedLocal 条；$serverError"
                            serverError != null -> serverError
                            serverIds.isEmpty() -> "已删除 ${pageIds.size} 条"
                            else -> "已删除 ${pageIds.size} 条，可在回收站恢复"
                        },
                    )
                }
            } finally {
                _state.update { it.copy(deleting = false) }
            }
        }
    }

    fun retryAllFailed() {
        viewModelScope.launch { runCatching { outbox.retryAllFailed() } }
    }

    private fun processShare() {
        if (_state.value.busy) return
        if (prefs.user == null) return
        val pending = shareBus.take() ?: return
        val text = pending.text?.trim().orEmpty()
        val locals = pending.uris.mapNotNull { localOf(it) }
        if (text.isEmpty() && locals.isEmpty()) return
        viewModelScope.launch {
            try {
                if (text.isNotEmpty()) enqueueText(text)
                val queued = if (locals.isNotEmpty()) enqueueLocals(locals) else 0
                if (text.isNotEmpty() || queued > 0) {
                    locals.mapNotNull { local ->
                        local.uri.takeIf { it.scheme == "file" }?.path?.let { File(it) }
                    }.forEach { runCatching { it.delete() } }
                    val result = outbox.flush()
                    _state.update {
                        it.copy(
                            message = if (queued > 0) {
                                queuedMessage(queued, "已贴入 $queued 个分享文件", result)
                            } else {
                                resultMessage(result, "已记下")
                            },
                        )
                    }
                    if (result.uploaded > 0) loadTimeline()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = e.message ?: "分享内容提交失败") }
            }
            processShare()
        }
    }

    private suspend fun enqueueText(text: String) {
        val sid = spaceId
        if (InboxLogic.isSingleUrl(text)) {
            outbox.enqueueUrl(sid, InboxLogic.cleanUrl(text))
        } else {
            outbox.enqueueText(sid, InboxLogic.noteTitle(text, defaultTitle()), text)
        }
    }

    private suspend fun enqueueLocals(locals: List<LocalUpload>): Int {
        val sid = spaceId
        var queued = 0
        for (local in locals) {
            try {
                outbox.enqueueFile(
                    spaceId = sid,
                    uri = local.uri,
                    name = local.name,
                    mime = local.mime,
                    size = local.size,
                    description = uploadDescription(local),
                )
                queued++
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // 单个文件复制失败不影响其余文件入队
            }
        }
        return queued
    }

    private fun resultMessage(result: OutboxFlushResult, doneText: String): String = when {
        result.networkDown -> "已离线暂存，联网后自动上传"
        result.pending > 0 -> "已暂存，联网后自动上传"
        result.failed > 0 && result.uploaded == 0 -> "上传失败，可点条目重试"
        result.notes.isNotEmpty() -> "站点不在抓取白名单，已存为链接笔记"
        else -> doneText
    }

    private fun queuedMessage(queued: Int, successTemplate: String, result: OutboxFlushResult): String = when {
        result.networkDown -> "已离线暂存 $queued 个文件，联网后自动上传"
        result.pending > 0 -> "$queued 个文件已暂存，联网后自动上传"
        result.failed > 0 && result.uploaded == 0 -> "文件暂存成功，上传失败可点条目重试"
        else -> successTemplate.replace("{n}", queued.toString())
    }

    /** 分享复制过来的 file:// 拿不到 SIZE/MIME，按文件本体补齐，避免进度恒 0。 */
    private fun localOf(uri: Uri): LocalUpload? = runCatching {
        if (uri.scheme == "file") {
            val file = File(requireNotNull(uri.path))
            LocalUpload(
                uri = uri,
                name = file.name,
                size = file.length(),
                mime = MimeTypeMap.getSingleton()
                    .getMimeTypeFromExtension(file.extension.lowercase()),
            )
        } else {
            uploads.describe(uri)
        }
    }.getOrNull()

    /** 服务端无解析器的格式需要 description 才会走 description-only 分支，否则 400。 */
    private fun uploadDescription(local: LocalUpload): String? = when {
        local.mime?.startsWith("audio/", ignoreCase = true) == true -> "随手贴录音"
        local.mime?.startsWith("image/", ignoreCase = true) == true -> "随手贴照片"
        else -> "随手贴文件"
    }

    private fun entryOf(item: OutboxItem): InboxEntry {
        val type = when (item.kind) {
            OutboxLogic.KIND_URL -> "webclip"
            OutboxLogic.KIND_FILE -> "file"
            else -> "note"
        }
        val title = when {
            item.kind == OutboxLogic.KIND_FILE && !item.name.isNullOrBlank() -> item.name.orEmpty()
            item.kind == OutboxLogic.KIND_URL -> OutboxLogic.linkNoteTitle(item.text.orEmpty())
            else -> OutboxLogic.noteTitle(item.text.orEmpty(), defaultTitle(item.createdAt))
        }
        return InboxEntry(
            page = PageSummary(
                id = InboxLogic.OUTBOX_PREFIX + item.id,
                spaceId = item.spaceId.orEmpty(),
                parentId = null,
                type = type,
                title = title,
                status = null,
                filename = item.name.takeIf { item.kind == OutboxLogic.KIND_FILE },
                mime = item.mime,
                position = 0,
                createdAt = OutboxLogic.isoOf(item.createdAt),
                updatedAt = item.lastError,
                pending = true,
            ),
            outboxId = item.id,
            outboxState = item.state,
            outboxError = item.lastError,
        )
    }

    private fun offlineFallback(message: String?) {
        // 有本地待传/缓存内容时保持列表可用，只记录错误供空态提示。
        _state.update { st ->
            when {
                st.items.isNotEmpty() || st.pending.isNotEmpty() -> st.copy(loading = false)
                else -> st.copy(loading = false, error = message)
            }
        }
    }

    private fun defaultTitle(epochMs: Long = System.currentTimeMillis()): String {
        val now = LocalDateTime.ofInstant(
            java.time.Instant.ofEpochMilli(epochMs),
            java.time.ZoneId.systemDefault(),
        ).format(DateTimeFormatter.ofPattern("M月d日 HH:mm"))
        return "随手贴 $now"
    }
}
