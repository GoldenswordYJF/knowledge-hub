package com.knowledgehub.feature.secretary

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.SecretaryBulkItem
import com.knowledgehub.core.network.SecretaryBulkRequest
import com.knowledgehub.core.network.SecretaryDecomposeRequest
import com.knowledgehub.core.network.SecretaryDepsRequest
import com.knowledgehub.core.network.SecretaryDetailDto
import com.knowledgehub.core.network.SecretaryTaskDto
import com.knowledgehub.core.network.apiCall
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.time.ZoneId
import javax.inject.Inject

/** 任务详情：字段编辑、前置/后置关系、子任务、AI 拆解、完成门禁。 */
@HiltViewModel
class SecretaryDetailViewModel @Inject constructor(
    private val api: KhApi,
    savedStateHandle: SavedStateHandle,
) : ViewModel() {
    private val taskId: String = savedStateHandle.get<String>("taskId").orEmpty()
    private val zone = ZoneId.systemDefault()

    data class DetailState(
        val detail: SecretaryDetailDto? = null,
        val all: List<SecretaryTaskDto> = emptyList(),
        val drafts: List<DraftItem> = emptyList(),
        val busy: Boolean = false,
        val error: String? = null,
        val dependencyOpen: Boolean = false,
    )

    private val _state = MutableStateFlow(DetailState())
    val state: StateFlow<DetailState> = _state.asStateFlow()

    fun load() {
        viewModelScope.launch {
            runCatching {
                val detail = apiCall { api.secretaryTask(taskId) }
                val all = apiCall { api.secretaryTasks(limit = 100, tz = zone.id) }.items
                detail to all
            }.onSuccess { (detail, all) -> _state.update { it.copy(detail = detail, all = all, error = null) } }
                .onFailure { e -> _state.update { it.copy(error = message(e)) } }
        }
    }

    fun patch(body: JsonObject, force: Boolean = false) {
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            runCatching {
                val payload = buildJsonObject {
                    body.forEach { (k, v) -> put(k, v) }
                    if (force) put("force", JsonPrimitive(true))
                }
                apiCall { api.patchSecretaryTask(taskId, payload) }
            }.onSuccess {
                _state.update { it.copy(busy = false) }
                load()
            }.onFailure { e ->
                val err = e as? ApiException
                _state.update {
                    it.copy(
                        busy = false,
                        error = if (err?.code == "SECRETARY_DEPENDENCY_OPEN") null else message(e),
                        dependencyOpen = err?.code == "SECRETARY_DEPENDENCY_OPEN",
                    )
                }
            }
        }
    }

    fun confirmForce() {
        _state.update { it.copy(dependencyOpen = false) }
        patch(buildJsonObject { put("status", JsonPrimitive("done")) }, force = true)
    }

    fun dismissDependencyDialog() {
        _state.update { it.copy(dependencyOpen = false) }
    }

    fun setDeps(ids: List<String>) {
        viewModelScope.launch {
            runCatching { apiCall { api.setSecretaryDeps(taskId, SecretaryDepsRequest(ids)) } }
                .onSuccess { load() }
                .onFailure { e -> _state.update { it.copy(error = message(e)) } }
        }
    }

    fun decompose() {
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            runCatching { apiCall { api.decomposeSecretary(taskId, SecretaryDecomposeRequest(zone.id)) } }
                .onSuccess { r ->
                    _state.update {
                        it.copy(
                            busy = false,
                            drafts = r.tasks.map { d ->
                                DraftItem(d.title, d.detail, d.dueAt, d.priority, d.question, d.dependsOn.toSet())
                            },
                        )
                    }
                }
                .onFailure { e -> _state.update { it.copy(busy = false, error = message(e)) } }
        }
    }

    fun applyDecompose() {
        val picked = _state.value.drafts.withIndex().filter { it.value.include }
        if (picked.isEmpty()) return
        val remap = picked.withIndex().associate { (next, item) -> item.index to next }
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            runCatching {
                apiCall {
                    api.bulkSecretary(
                        SecretaryBulkRequest(
                            tasks = picked.map { (_, d) ->
                                SecretaryBulkItem(d.title, d.detail, d.dueAt, d.priority, d.deps.mapNotNull { remap[it] }.sorted())
                            },
                            parentTaskId = taskId,
                        ),
                    )
                }
            }.onSuccess { _state.update { it.copy(busy = false, drafts = emptyList()) }; load() }
                .onFailure { e -> _state.update { it.copy(busy = false, error = message(e)) } }
        }
    }

    fun delete(onDone: () -> Unit) {
        viewModelScope.launch {
            runCatching { apiCall { api.deleteSecretaryTask(taskId) } }
                .onSuccess { onDone() }
                .onFailure { e -> _state.update { it.copy(error = message(e)) } }
        }
    }

    private fun message(e: Throwable): String = (e as? ApiException)?.message ?: e.message ?: "请求失败"
}
