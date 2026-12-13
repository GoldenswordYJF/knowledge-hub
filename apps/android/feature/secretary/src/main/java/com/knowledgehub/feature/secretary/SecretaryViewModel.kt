package com.knowledgehub.feature.secretary

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.SecretaryBulkItem
import com.knowledgehub.core.network.SecretaryBulkRequest
import com.knowledgehub.core.network.SecretaryExtractRequest
import com.knowledgehub.core.network.SecretaryTaskDto
import com.knowledgehub.core.network.apiCall
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import javax.inject.Inject

data class DraftItem(
    val title: String,
    val detail: String = "",
    val dueAt: String? = null,
    val priority: String = "normal",
    val question: String? = null,
    val deps: Set<Int> = emptySet(),
    val include: Boolean = true,
)

data class SecretaryUiState(
    val loading: Boolean = false,
    val tasks: List<SecretaryTaskDto> = emptyList(),
    val input: String = "",
    val drafts: List<DraftItem> = emptyList(),
    val busy: Boolean = false,
    val error: String? = null,
    val dependencyOpenTask: SecretaryTaskDto? = null,
)

@HiltViewModel
class SecretaryViewModel @Inject constructor(private val api: KhApi) : ViewModel() {
    private val zone = ZoneId.systemDefault()
    private val dueInputFormat = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm")
    private val _state = MutableStateFlow(SecretaryUiState())
    val state: StateFlow<SecretaryUiState> = _state.asStateFlow()

    fun onInput(value: String) = _state.update { it.copy(input = value) }

    fun load() {
        _state.update { it.copy(loading = true, error = null) }
        viewModelScope.launch {
            runCatching { apiCall { api.secretaryTasks(limit = 100, tz = zone.id) } }
                .onSuccess { r -> _state.update { it.copy(loading = false, tasks = r.items) } }
                .onFailure { e -> _state.update { it.copy(loading = false, error = message(e)) } }
        }
    }

    fun extract() {
        val text = _state.value.input.trim()
        if (text.isEmpty()) return
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            runCatching { apiCall { api.extractSecretary(SecretaryExtractRequest(text, zone.id)) } }
                .onSuccess { r ->
                    val drafts = r.tasks.map { d ->
                        DraftItem(d.title, d.detail, localDueText(d.dueAt), d.priority, d.question, d.dependsOn.toSet())
                    }
                    _state.update { it.copy(busy = false, drafts = drafts) }
                }
                .onFailure { e ->
                    _state.update {
                        it.copy(
                            busy = false,
                            error = "${message(e)}（已按行拆分，可手动整理）",
                            drafts = text.split('\n').map { line -> DraftItem(line.trim()) }.filter { it.title.isNotBlank() },
                        )
                    }
                }
        }
    }

    fun updateDraft(index: Int, transform: (DraftItem) -> DraftItem) =
        _state.update { s -> s.copy(drafts = s.drafts.mapIndexed { i, d -> if (i == index) transform(d) else d }) }

    fun confirmDrafts() {
        val picked = _state.value.drafts.withIndex().filter { it.value.include && it.value.title.isNotBlank() }
        if (picked.isEmpty()) return
        val remap = picked.withIndex().associate { (next, item) -> item.index to next }
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            runCatching {
                apiCall {
                    api.bulkSecretary(
                        SecretaryBulkRequest(
                            tasks = picked.map { (_, d) ->
                                // 提交时才把本地写法转成带偏移的 ISO：后端 bulk 按 DEFAULT_TZ 解析裸时间
                                SecretaryBulkItem(d.title, d.detail, SecretaryDueInput.toOffsetIso(d.dueAt, zone), d.priority, d.deps.mapNotNull { remap[it] }.sorted())
                            },
                            sourceText = _state.value.input.ifBlank { null },
                        ),
                    )
                }
            }.onSuccess {
                _state.update { it.copy(busy = false, drafts = emptyList(), input = "") }
                load()
            }.onFailure { e -> _state.update { it.copy(busy = false, error = message(e)) } }
        }
    }

    fun setStatus(task: SecretaryTaskDto, status: String, force: Boolean = false) {
        viewModelScope.launch {
            runCatching {
                apiCall {
                    api.patchSecretaryTask(task.id, buildJsonObject {
                        put("status", JsonPrimitive(status))
                        if (force) put("force", JsonPrimitive(true))
                    })
                }
            }.onSuccess { load() }
                .onFailure { e ->
                    val api = e as? ApiException
                    _state.update {
                        it.copy(
                            error = if (api?.code == "SECRETARY_DEPENDENCY_OPEN") null else message(e),
                            dependencyOpenTask = if (api?.code == "SECRETARY_DEPENDENCY_OPEN") task else null,
                        )
                    }
                }
        }
    }

    fun confirmForceDone() {
        val task = _state.value.dependencyOpenTask ?: return
        _state.update { it.copy(dependencyOpenTask = null) }
        setStatus(task, "done", force = true)
    }

    fun dismissDependencyDialog() {
        _state.update { it.copy(dependencyOpenTask = null) }
    }

    fun delete(task: SecretaryTaskDto) {
        viewModelScope.launch {
            runCatching { apiCall { api.deleteSecretaryTask(task.id) } }
                .onSuccess { load() }
                .onFailure { e -> _state.update { it.copy(error = message(e)) } }
        }
    }

    private fun message(e: Throwable): String = (e as? ApiException)?.message ?: e.message ?: "请求失败"

    /** 后端 extract 返回 UTC ISO 字符串；编辑器里展示本地时间，后端 parseDueAt 也接受这种无时区写法。 */
    private fun localDueText(raw: String?): String? =
        raw?.let { runCatching { OffsetDateTime.parse(it).atZoneSameInstant(zone).format(dueInputFormat) }.getOrNull() }
}
