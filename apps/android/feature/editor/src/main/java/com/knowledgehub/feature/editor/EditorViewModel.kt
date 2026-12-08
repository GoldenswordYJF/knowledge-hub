package com.knowledgehub.feature.editor

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.data.DraftRepository
import com.knowledgehub.core.data.PageRepository
import com.knowledgehub.core.network.ApiException
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

data class EditorUiState(
    val loading: Boolean = true,
    val isNew: Boolean = false,
    val title: String = "",
    val markdown: String = "",
    val revision: Int = 0,
    val readOnly: Boolean = false,
    val error: String? = null,
    val saving: Boolean = false,
    val conflict: Boolean = false,
    val message: String? = null,
    val loadedTitle: String = "",
    val loadedMarkdown: String = "",
) {
    val dirty: Boolean get() = title != loadedTitle || markdown != loadedMarkdown
}

@HiltViewModel
class EditorViewModel @Inject constructor(
    private val repo: PageRepository,
    private val drafts: DraftRepository,
    savedStateHandle: SavedStateHandle,
) : ViewModel() {
    private val spaceId: String? = savedStateHandle.get<String>("spaceId")

    /** 新建笔记在首次保存成功前没有服务端页面，保持为空即不落库。 */
    private var pageId: String? = savedStateHandle.get<String>("pageId")

    private val _state = MutableStateFlow(EditorUiState(isNew = pageId == null))
    val state: StateFlow<EditorUiState> = _state.asStateFlow()

    init {
        if (pageId == null) {
            _state.update { it.copy(loading = false) }
        } else {
            load()
        }
    }

    fun load() {
        val id = pageId ?: return
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null, conflict = false) }
            try {
                val page = repo.page(id)
                val draft = runCatching { drafts.get(id) }.getOrNull()
                val serverTitle = page.title
                val serverMarkdown = page.markdown.orEmpty()
                val restored = draft?.takeIf {
                    it.title != serverTitle || it.markdown != serverMarkdown
                }
                _state.update {
                    it.copy(
                        loading = false,
                        title = restored?.title ?: serverTitle,
                        markdown = restored?.markdown ?: serverMarkdown,
                        revision = page.revision,
                        readOnly = page.type != "note",
                        loadedTitle = serverTitle,
                        loadedMarkdown = serverMarkdown,
                        error = if (page.type != "note") "该类型页面不支持直接编辑正文" else null,
                        message = if (restored != null) "已恢复本地草稿，保存后同步" else null,
                    )
                }
            } catch (e: ApiException) {
                _state.update { it.copy(loading = false, error = e.message) }
            }
        }
    }

    fun onTitleChange(value: String) {
        _state.update { it.copy(title = value) }
    }

    fun onMarkdownChange(value: String) {
        _state.update { it.copy(markdown = value) }
    }

    fun save() {
        val current = _state.value
        if (current.saving || current.readOnly || current.loading) return
        if (pageId == null) {
            createNote(current)
        } else {
            saveNote(current)
        }
    }

    /** 新建模式：标题和正文都为空则什么都不做，避免产生空白笔记。 */
    private fun createNote(current: EditorUiState) {
        if (current.title.isBlank() && current.markdown.isBlank()) {
            _state.update { it.copy(message = "空白笔记不保存") }
            return
        }
        val space = spaceId
        if (space.isNullOrBlank()) {
            _state.update { it.copy(message = "缺少空间信息，无法新建笔记") }
            return
        }
        viewModelScope.launch {
            _state.update { it.copy(saving = true) }
            val title = current.title.ifBlank { "未命名笔记" }
            try {
                val created = repo.createNote(space, null, title, current.markdown)
                pageId = created.id
                _state.update {
                    it.copy(
                        saving = false,
                        isNew = false,
                        title = title,
                        revision = created.revision,
                        loadedTitle = title,
                        loadedMarkdown = current.markdown,
                        message = "已创建笔记",
                    )
                }
            } catch (e: ApiException) {
                _state.update {
                    val message = if (e.code == "NETWORK") "网络不可用，无法新建笔记" else e.message
                    it.copy(saving = false, message = message)
                }
            }
        }
    }

    private fun saveNote(current: EditorUiState) {
        val id = pageId ?: return
        viewModelScope.launch {
            _state.update { it.copy(saving = true) }
            try {
                val title = current.title.ifBlank { "未命名笔记" }
                val result = repo.saveNote(id, current.revision, title, current.markdown)
                runCatching { drafts.delete(id) }
                _state.update {
                    it.copy(
                        saving = false,
                        revision = result.revision,
                        title = title,
                        loadedTitle = title,
                        loadedMarkdown = current.markdown,
                        message = "已保存（版本 ${result.revision}）",
                    )
                }
            } catch (e: ApiException) {
                val title = current.title.ifBlank { "未命名笔记" }
                runCatching { drafts.save(id, title, current.markdown, current.revision) }
                if (e.httpStatus == 409) {
                    _state.update { it.copy(saving = false, conflict = true) }
                } else {
                    val message = if (e.code == "NETWORK") {
                        "网络不可用，已保存到本地草稿"
                    } else {
                        "${e.message}（已保存到本地草稿）"
                    }
                    _state.update { it.copy(saving = false, message = message) }
                }
            }
        }
    }

    fun dismissConflict() {
        _state.update { it.copy(conflict = false) }
    }

    fun reloadLatest() {
        load()
    }

    fun consumeMessage() {
        _state.update { it.copy(message = null) }
    }
}
