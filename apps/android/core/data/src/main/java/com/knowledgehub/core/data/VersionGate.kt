package com.knowledgehub.core.data

import com.knowledgehub.core.network.ApiException
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

data class VersionGateState(val current: String = "", val required: String? = null, val blocked: Boolean = false)

/** minAppVersion 门禁：低于服务器要求时阻塞写操作（阅读不受影响）。 */
@Singleton
class VersionGate @Inject constructor(private val config: ConfigRepository) {
    private val _state = MutableStateFlow(VersionGateState())
    val state: StateFlow<VersionGateState> = _state.asStateFlow()

    fun bind(versionName: String) {
        _state.update { it.copy(current = versionName) }
        recompute()
    }

    suspend fun refresh() {
        config.refresh()?.let { client ->
            _state.update { it.copy(required = client.minAppVersion) }
        }
        recompute()
    }

    fun ensureWritable() {
        val state = _state.value
        if (!state.blocked) return
        throw ApiException(
            code = "APP_UPDATE_REQUIRED",
            message = "当前版本 ${state.current} 低于服务器要求 ${state.required}，请升级后再操作",
            httpStatus = 426,
        )
    }

    private fun recompute() {
        _state.update {
            val required = it.required
            it.copy(blocked = required != null && compareVersions(it.current, required) < 0)
        }
    }
}

/** 点分数字版本比较：1.0.0 < 1.0.10 < 1.1；非数字后缀忽略。 */
fun compareVersions(a: String, b: String): Int {
    val left = parts(a)
    val right = parts(b)
    val size = maxOf(left.size, right.size)
    for (i in 0 until size) {
        val diff = left.getOrElse(i) { 0 } - right.getOrElse(i) { 0 }
        if (diff != 0) return diff
    }
    return 0
}

private fun parts(version: String): List<Int> =
    version.trim().split('.').map { segment -> segment.takeWhile { it.isDigit() }.toIntOrNull() ?: 0 }
