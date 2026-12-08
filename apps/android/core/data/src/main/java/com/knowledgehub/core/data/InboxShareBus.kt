package com.knowledgehub.core.data

import android.net.Uri
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import javax.inject.Inject
import javax.inject.Singleton

/**
 * APP 外部分享到随手贴的暂存区。
 * 只活在进程内：分享内容已在 MainActivity 复制进 cache，进程被杀后由系统清理，
 * 这里不承担跨进程持久化（S2 不做前台服务/持久队列）。
 */
@Singleton
class InboxShareBus @Inject constructor() {

    data class Pending(val text: String?, val uris: List<Uri>)

    private val _pending = MutableStateFlow<Pending?>(null)
    val pending: StateFlow<Pending?> = _pending.asStateFlow()

    /** 连续分享合并成一条，避免后一次覆盖前一次。只允许主线程调用。 */
    fun offer(text: String?, uris: List<Uri>) {
        if (text.isNullOrBlank() && uris.isEmpty()) return
        _pending.update { old ->
            val mergedText = listOfNotNull(old?.text, text?.trim()?.takeIf { it.isNotEmpty() })
                .joinToString("\n")
                .ifBlank { null }
            Pending(mergedText, old?.uris.orEmpty() + uris)
        }
    }

    fun take(): Pending? {
        val current = _pending.value ?: return null
        _pending.value = null
        return current
    }
}
