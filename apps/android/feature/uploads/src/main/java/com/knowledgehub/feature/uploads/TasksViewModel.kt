package com.knowledgehub.feature.uploads

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.data.JobsRepository
import com.knowledgehub.core.model.JobInfo
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.ui.jobActive
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

data class TasksUiState(
    val loading: Boolean = true,
    val items: List<JobInfo> = emptyList(),
    val nextCursor: String? = null,
    val hasMore: Boolean = false,
    val loadingMore: Boolean = false,
    val error: String? = null,
)

@HiltViewModel
class TasksViewModel @Inject constructor(private val repo: JobsRepository) : ViewModel() {
    private val _state = MutableStateFlow(TasksUiState())
    val state: StateFlow<TasksUiState> = _state.asStateFlow()

    init {
        refresh()
    }

    fun refresh() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null) }
            try {
                val page = repo.jobs()
                _state.update {
                    it.copy(
                        loading = false,
                        items = page.items,
                        nextCursor = page.nextCursor,
                        hasMore = page.hasMore,
                    )
                }
            } catch (e: ApiException) {
                _state.update { it.copy(loading = false, error = e.message) }
            }
        }
    }

    fun loadMore() {
        val current = _state.value
        val cursor = current.nextCursor ?: return
        if (current.loadingMore) return
        viewModelScope.launch {
            _state.update { it.copy(loadingMore = true) }
            try {
                val page = repo.jobs(cursor = cursor)
                _state.update {
                    it.copy(
                        loadingMore = false,
                        items = it.items + page.items,
                        nextCursor = page.nextCursor,
                        hasMore = page.hasMore,
                    )
                }
            } catch (e: ApiException) {
                _state.update { it.copy(loadingMore = false, error = e.message) }
            }
        }
    }
}

data class JobDetailUiState(
    val loading: Boolean = true,
    val jobId: String = "",
    val job: JobInfo? = null,
    val error: String? = null,
    val retrying: Boolean = false,
    val message: String? = null,
)

@HiltViewModel
class JobDetailViewModel @Inject constructor(
    private val repo: JobsRepository,
    savedStateHandle: SavedStateHandle,
) : ViewModel() {
    private val routeJobId: String = checkNotNull(savedStateHandle["jobId"])
    private var activeJobId: String = routeJobId
    private var poller: Job? = null

    private val _state = MutableStateFlow(JobDetailUiState(jobId = routeJobId))
    val state: StateFlow<JobDetailUiState> = _state.asStateFlow()

    init {
        startPolling()
    }

    fun refresh() {
        poller?.cancel()
        startPolling()
    }

    fun retry() {
        val job = _state.value.job ?: return
        viewModelScope.launch {
            _state.update { it.copy(retrying = true, message = null) }
            try {
                val newId = repo.retry(job.id)
                activeJobId = newId
                _state.update { it.copy(retrying = false, jobId = newId, message = "已重新排队") }
                poller?.cancel()
                startPolling()
            } catch (e: ApiException) {
                _state.update { it.copy(retrying = false, message = e.message) }
            }
        }
    }

    fun consumeMessage() {
        _state.update { it.copy(message = null) }
    }

    private fun startPolling() {
        poller = viewModelScope.launch {
            _state.update { it.copy(loading = it.job == null, error = null) }
            while (true) {
                try {
                    val job = repo.job(activeJobId)
                    _state.update { it.copy(loading = false, job = job) }
                    if (!jobActive(job.status)) break
                } catch (e: ApiException) {
                    _state.update { it.copy(loading = false, error = e.message) }
                    break
                }
                delay(2500)
            }
        }
    }
}
