package com.knowledgehub.feature.uploads

import android.net.Uri
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.data.LocalUpload
import com.knowledgehub.core.data.PageRepository
import com.knowledgehub.core.data.UploadRepository
import com.knowledgehub.core.model.Space
import com.knowledgehub.core.network.ApiException
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

enum class UploadStatus { WAITING, UPLOADING, DONE, FAILED }

data class UploadItemUi(
    val id: String,
    val uri: Uri,
    val name: String,
    val size: Long,
    val mime: String?,
    val status: UploadStatus = UploadStatus.WAITING,
    val progress: Float = 0f,
    val message: String? = null,
    val pageId: String? = null,
)

data class UploadUiState(
    val spaces: List<Space> = emptyList(),
    val spaceId: String? = null,
    val items: List<UploadItemUi> = emptyList(),
    val uploading: Boolean = false,
    val message: String? = null,
)

@HiltViewModel
class UploadViewModel @Inject constructor(
    private val repo: UploadRepository,
    pages: PageRepository,
    savedStateHandle: SavedStateHandle,
) : ViewModel() {
    private val routeSpaceId: String? = savedStateHandle["spaceId"]

    private val _state = MutableStateFlow(UploadUiState(spaceId = routeSpaceId))
    val state: StateFlow<UploadUiState> = _state.asStateFlow()

    private var worker: Job? = null

    init {
        viewModelScope.launch {
            try {
                val spaces = pages.spaces()
                val selected = routeSpaceId
                    ?: spaces.firstOrNull { it.myRole == "editor" || it.myRole == "owner" }?.id
                    ?: spaces.firstOrNull()?.id
                _state.update { it.copy(spaces = spaces, spaceId = it.spaceId ?: selected) }
                drain()
            } catch (e: ApiException) {
                _state.update { it.copy(message = e.message) }
            }
        }
    }

    fun selectSpace(id: String) {
        _state.update { it.copy(spaceId = id) }
        drain()
    }

    fun add(uris: List<Uri>) {
        if (uris.isEmpty()) return
        val added = uris.map { repo.describe(it) }.map { local ->
            UploadItemUi(local.id, local.uri, local.name, local.size, local.mime)
        }
        _state.update { it.copy(items = it.items + added) }
        drain()
    }

    fun retry(id: String) {
        updateItem(id) { it.copy(status = UploadStatus.WAITING, progress = 0f, message = null) }
        drain()
    }

    fun cancelCurrent() {
        val active = _state.value.items.firstOrNull { it.status == UploadStatus.UPLOADING } ?: return
        updateItem(active.id) { it.copy(status = UploadStatus.FAILED, message = "已取消") }
        worker?.cancel()
        worker = null
        _state.update { it.copy(uploading = false) }
    }

    fun consumeMessage() {
        _state.update { it.copy(message = null) }
    }

    private fun drain() {
        if (worker?.isActive == true) return
        val spaceId = _state.value.spaceId ?: return
        if (_state.value.items.none { it.status == UploadStatus.WAITING }) return
        _state.update { it.copy(uploading = true) }
        worker = viewModelScope.launch {
            while (true) {
                val next = _state.value.items.firstOrNull { it.status == UploadStatus.WAITING } ?: break
                updateItem(next.id) { it.copy(status = UploadStatus.UPLOADING, progress = 0f) }
                try {
                    val outcome = repo.upload(
                        spaceId = spaceId,
                        upload = LocalUpload(next.id, next.uri, next.name, next.size, next.mime),
                        onProgress = { sent, total ->
                            val fraction = if (total > 0) (sent.toFloat() / total).coerceIn(0f, 1f) else 0f
                            updateItem(next.id) { it.copy(progress = fraction) }
                        },
                    )
                    updateItem(next.id) {
                        it.copy(status = UploadStatus.DONE, progress = 1f, pageId = outcome.pageId)
                    }
                } catch (e: CancellationException) {
                    updateItem(next.id) { it.copy(status = UploadStatus.FAILED, message = "已取消") }
                    throw e
                } catch (e: ApiException) {
                    updateItem(next.id) { it.copy(status = UploadStatus.FAILED, message = e.message) }
                } catch (e: Exception) {
                    updateItem(next.id) { it.copy(status = UploadStatus.FAILED, message = e.message ?: "上传失败") }
                }
            }
            _state.update { it.copy(uploading = false) }
        }
    }

    private fun updateItem(id: String, transform: (UploadItemUi) -> UploadItemUi) {
        _state.update { state ->
            state.copy(items = state.items.map { if (it.id == id) transform(it) else it })
        }
    }
}
