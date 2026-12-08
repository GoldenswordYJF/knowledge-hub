package com.knowledgehub.core.data

import android.content.Context
import android.media.MediaRecorder
import android.net.Uri
import com.knowledgehub.core.datastore.AppPreferences
import dagger.hilt.android.qualifiers.ApplicationContext
import java.io.File
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * 应用级录音器：录音、计时与上传都不挂在页面 ViewModel 上，
 * 这样退到后台或离开随手贴后录音仍能继续，上传也不会被页面销毁取消。
 */
@Singleton
class AudioRecorder @Inject constructor(
    @ApplicationContext private val context: Context,
    private val outbox: InboxOutboxRepository,
    private val prefs: AppPreferences,
) {
    data class State(
        val recording: Boolean = false,
        val seconds: Int = 0,
        val uploading: Boolean = false,
        val message: String? = null,
        val finishedAt: Long = 0L,
        val shortPending: Boolean = false,
        val shortSeconds: Int = 0,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private var recorder: MediaRecorder? = null
    private var file: File? = null
    private var spaceId: String? = null
    private var userId: String? = null
    private var description: String = "随手贴录音"
    private var ticker: Job? = null
    private var maxDurationReached = false
    private var shortFile: File? = null
    private var shortSpace: String? = null
    private var shortOwner: String? = null

    init {
        scope.launch(Dispatchers.IO) { sweepOldFiles() }
    }

    @Suppress("DEPRECATION")
    fun start(spaceId: String, file: File, description: String): Boolean {
        if (_state.value.recording || _state.value.uploading) return false
        if (_state.value.shortPending) return false
        val r = MediaRecorder()
        try {
            r.setAudioSource(MediaRecorder.AudioSource.MIC)
            r.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            r.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            r.setAudioSamplingRate(16_000)
            r.setAudioChannels(1)
            r.setAudioEncodingBitRate(64_000)
            r.setMaxDuration(MAX_RECORD_MS)
            r.setOutputFile(file.absolutePath)
            r.setOnErrorListener { _, what, extra -> onError(what, extra) }
            r.prepare()
            r.start()
        } catch (e: Exception) {
            runCatching { r.release() }
            file.delete()
            _state.value = State(message = "无法开始录音：${e.message ?: "麦克风不可用"}")
            return false
        }
        r.setOnInfoListener { _, what, _ ->
            if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED) {
                maxDurationReached = true
                stop()
            }
        }
        recorder = r
        this.file = file
        this.spaceId = spaceId
        this.userId = prefs.user?.id
        this.description = description
        maxDurationReached = false
        _state.value = State(recording = true)
        ticker?.cancel()
        ticker = scope.launch {
            while (isActive) {
                delay(1_000)
                _state.update { if (it.recording) it.copy(seconds = it.seconds + 1) else it }
            }
        }
        return true
    }

    /** 幂等：用户、通知按钮或时长上限同时触发时只有第一下生效。 */
    fun stop() {
        val r = recorder ?: return
        recorder = null
        ticker?.cancel()
        ticker = null
        val recorded = file
        file = null
        var failed = false
        try {
            r.stop()
        } catch (e: Exception) {
            // 达到时长上限后系统已自行停止，再 stop 会抛异常，不代表录音损坏。
            failed = !maxDurationReached
        }
        maxDurationReached = false
        runCatching { r.release() }
        if (recorded == null) {
            _state.value = State()
            return
        }
        if (failed || !recorded.exists() || recorded.length() < MIN_RECORD_BYTES) {
            recorded.delete()
            _state.value = State(message = "录音太短，未保存")
            return
        }
        val targetSpace = spaceId
        val owner = userId
        spaceId = null
        userId = null
        val secs = _state.value.seconds
        if (secs < SHORT_RECORD_SECONDS) {
            // 微信式：太短的录音先问是否保存，确认前文件只留在本机。
            shortFile = recorded
            shortSpace = targetSpace
            shortOwner = owner
            _state.value = State(shortPending = true, shortSeconds = secs)
            return
        }
        upload(recorded, targetSpace, owner)
    }

    /** 短录音确认保存：走与正常录音一致的入队/上传流程。 */
    fun keepShort() {
        val recorded = shortFile ?: return
        val targetSpace = shortSpace
        val owner = shortOwner
        shortFile = null
        shortSpace = null
        shortOwner = null
        upload(recorded, targetSpace, owner)
    }

    /** 短录音确认放弃：直接删除本机文件。 */
    fun discardShort() {
        val recorded = shortFile ?: return
        shortFile = null
        shortSpace = null
        shortOwner = null
        recorded.delete()
        _state.value = State(message = "已放弃这条录音")
    }

    private fun upload(recorded: File, targetSpace: String?, owner: String?) {
        _state.value = State(uploading = true)
        scope.launch {
            if (targetSpace == null) {
                recorded.delete()
                _state.value = State(message = "随手贴空间尚未就绪，录音未保存")
                return@launch
            }
            if (prefs.user?.id != owner) {
                recorded.delete()
                _state.value = State(message = "账号已切换，录音未上传")
                return@launch
            }
            try {
                val id = outbox.enqueueFile(
                    spaceId = targetSpace,
                    uri = Uri.fromFile(recorded),
                    name = recorded.name,
                    mime = "audio/mp4",
                    size = recorded.length(),
                    description = description,
                )
                outbox.flush()
                val stillPending = outbox.exists(id)
                _state.value = State(
                    message = if (stillPending) {
                        "录音已离线暂存，联网后自动上传"
                    } else {
                        "已上传录音，正在后台转写"
                    },
                    finishedAt = System.currentTimeMillis(),
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = State(
                    message = "录音保存失败：${e.message ?: "本地存储异常"}，文件已保留",
                )
            }
        }
    }

    /** 前台服务起不来时由服务回传提示，不覆盖正在进行的录音状态。 */
    fun report(message: String) {
        if (!_state.value.recording && !_state.value.uploading && !_state.value.shortPending) {
            _state.value = State(message = message)
        }
    }

    fun consumeMessage() {
        _state.update { it.copy(message = null) }
    }

    private fun onError(what: Int, extra: Int) {
        val r = recorder ?: return
        recorder = null
        ticker?.cancel()
        ticker = null
        runCatching { r.release() }
        file?.delete()
        file = null
        spaceId = null
        userId = null
        _state.value = State(message = "录音中断（$what/$extra）")
    }

    private fun sweepOldFiles() {
        runCatching {
            val dir = File(context.cacheDir, "inbox")
            val cutoff = System.currentTimeMillis() - ORPHAN_TTL_MS
            dir.listFiles()?.forEach { f ->
                if (f.isFile && f.absolutePath != file?.absolutePath &&
                    f.absolutePath != shortFile?.absolutePath && f.lastModified() < cutoff
                ) {
                    f.delete()
                }
            }
        }
    }

    companion object {
        const val MAX_RECORD_MS = 10 * 60 * 1000
        private const val SHORT_RECORD_SECONDS = 3
        private const val MIN_RECORD_BYTES = 2 * 1024L
        private const val ORPHAN_TTL_MS = 24 * 60 * 60 * 1000L
    }
}
