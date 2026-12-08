package com.knowledgehub.feature.uploads

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.data.ClipRepository
import com.knowledgehub.core.data.JobsRepository
import com.knowledgehub.core.data.PageRepository
import com.knowledgehub.core.model.JobInfo
import com.knowledgehub.core.model.Space
import com.knowledgehub.core.network.ApiException
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

enum class ClipPhase { IDLE, SUBMITTING, POLLING, READY, FAILED }

data class ClipUiState(
    val url: String = "",
    val spaces: List<Space> = emptyList(),
    val spaceId: String? = null,
    val phase: ClipPhase = ClipPhase.IDLE,
    val jobStatus: String? = null,
    val pageId: String? = null,
    val jobId: String? = null,
    val error: String? = null,
)

@HiltViewModel
class ClipViewModel @Inject constructor(
    private val clips: ClipRepository,
    private val jobs: JobsRepository,
    pages: PageRepository,
    savedStateHandle: SavedStateHandle,
) : ViewModel() {
    private val routeSpaceId: String? = savedStateHandle["spaceId"]

    private val _state = MutableStateFlow(ClipUiState(spaceId = routeSpaceId))
    val state: StateFlow<ClipUiState> = _state.asStateFlow()

    private var poller: Job? = null
    private var lastSubmit: (() -> Unit)? = null

    init {
        viewModelScope.launch {
            try {
                val spaces = pages.spaces()
                val selected = routeSpaceId
                    ?: spaces.firstOrNull { it.myRole == "editor" || it.myRole == "owner" }?.id
                _state.update { it.copy(spaces = spaces, spaceId = it.spaceId ?: selected) }
            } catch (_: ApiException) {
            }
        }
    }

    fun onUrlChange(value: String) {
        _state.update { it.copy(url = value) }
    }

    fun selectSpace(id: String) {
        _state.update { it.copy(spaceId = id) }
    }

    fun submit() {
        val current = _state.value
        if (current.phase == ClipPhase.SUBMITTING || current.phase == ClipPhase.POLLING) return
        val url = current.url.trim()
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            _state.update { it.copy(phase = ClipPhase.FAILED, error = "链接需以 http:// 或 https:// 开头") }
            return
        }
        val spaceId = current.spaceId
        if (spaceId == null) {
            _state.update { it.copy(phase = ClipPhase.FAILED, error = "请选择目标空间") }
            return
        }
        lastSubmit = { submitUrl(url, spaceId) }
        submitUrl(url, spaceId)
    }

    fun retry() {
        val jobId = _state.value.jobId
        if (jobId != null) {
            viewModelScope.launch {
                _state.update { it.copy(phase = ClipPhase.SUBMITTING, error = null) }
                try {
                    val newId = jobs.retry(jobId)
                    _state.update { it.copy(jobId = newId) }
                    poll(newId)
                } catch (e: ApiException) {
                    _state.update { it.copy(phase = ClipPhase.FAILED, error = e.message) }
                }
            }
        } else {
            lastSubmit?.invoke()
        }
    }

    private fun submitUrl(url: String, spaceId: String) {
        poller?.cancel()
        viewModelScope.launch {
            _state.update {
                it.copy(phase = ClipPhase.SUBMITTING, error = null, jobStatus = null, jobId = null, pageId = null)
            }
            try {
                val outcome = clips.submit(url, spaceId)
                val outcomePageId = outcome.pageId
                val outcomeJobId = outcome.jobId
                when {
                    outcome.errorMessage != null || outcome.errorCode != null -> _state.update {
                        it.copy(
                            phase = ClipPhase.FAILED,
                            error = listOfNotNull(outcome.errorCode, outcome.errorMessage).joinToString("："),
                        )
                    }
                    outcomePageId != null && outcomeJobId == null -> _state.update {
                        it.copy(phase = ClipPhase.READY, pageId = outcomePageId)
                    }
                    outcomeJobId != null -> {
                        _state.update { it.copy(jobId = outcomeJobId, phase = ClipPhase.POLLING) }
                        poll(outcomeJobId)
                    }
                    else -> _state.update { it.copy(phase = ClipPhase.FAILED, error = "服务端未返回任务信息") }
                }
            } catch (e: ApiException) {
                _state.update { it.copy(phase = ClipPhase.FAILED, error = e.message) }
            }
        }
    }

    private fun poll(jobId: String) {
        poller?.cancel()
        poller = viewModelScope.launch {
            _state.update { it.copy(phase = ClipPhase.POLLING, error = null) }
            repeat(30) {
                try {
                    val job = jobs.job(jobId)
                    _state.update { it.copy(jobStatus = job.status) }
                    if (job.status == "ready") {
                        _state.update { it.copy(phase = ClipPhase.READY, pageId = job.pageId) }
                        return@launch
                    }
                    if (job.status == "failed" || job.status == "cancelled") {
                        _state.update { it.copy(phase = ClipPhase.FAILED, error = failureText(job)) }
                        return@launch
                    }
                } catch (e: ApiException) {
                    _state.update { it.copy(phase = ClipPhase.FAILED, error = e.message) }
                    return@launch
                }
                delay(2000)
            }
            _state.update { it.copy(phase = ClipPhase.FAILED, error = "抓取超时，可稍后在任务页查看结果") }
        }
    }

    private fun failureText(job: JobInfo): String =
        listOfNotNull(job.errorCode, job.errorMessage).joinToString("：").ifBlank { "抓取失败" }
}
