package com.knowledgehub.feature.space

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.data.PageRepository
import com.knowledgehub.core.datastore.AppPreferences
import com.knowledgehub.core.model.TrashItem
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

data class RecycleBinUiState(
    val loading: Boolean = true,
    val items: List<TrashItem> = emptyList(),
    val error: String? = null,
    val busy: Set<String> = emptySet(),
    val message: String? = null,
)

@HiltViewModel
class RecycleBinViewModel @Inject constructor(
    private val pages: PageRepository,
    private val prefs: AppPreferences,
) : ViewModel() {

    private val _state = MutableStateFlow(RecycleBinUiState())
    val state: StateFlow<RecycleBinUiState> = _state.asStateFlow()

    private var spaceId: String? = null
    private var loading = false

    init {
        load()
    }

    fun refresh() = load()

    fun consumeMessage() {
        _state.update { it.copy(message = null) }
    }

    /** 恢复整棵已删子树；父页仍在回收站或 slug 冲突时服务端会跳过并在这里提示。 */
    fun restore(id: String) {
        if (id in _state.value.busy) return
        viewModelScope.launch {
            _state.update { it.copy(busy = it.busy + id) }
            try {
                val result = pages.restorePages(listOf(id))
                if (result.restored > 0) {
                    _state.update {
                        it.copy(items = it.items.filterNot { row -> row.id == id }, message = "已恢复，可在随手贴中查看")
                    }
                } else {
                    _state.update { it.copy(message = "恢复失败：上级文档仍在回收站或存在同名内容") }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = "恢复失败：${e.message ?: "网络异常"}") }
            } finally {
                _state.update { it.copy(busy = it.busy - id) }
            }
        }
    }

    /** 彻底删除：服务端直接物理清理整棵子树（含对象字节），不可撤销。 */
    fun purge(id: String) {
        if (id in _state.value.busy) return
        viewModelScope.launch {
            _state.update { it.copy(busy = it.busy + id) }
            try {
                val result = pages.purgePages(listOf(id))
                _state.update {
                    it.copy(
                        items = it.items.filterNot { row -> row.id == id },
                        message = "已彻底删除 ${result.deletedPages} 项，无法恢复",
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = "删除失败：${e.message ?: "网络异常"}") }
            } finally {
                _state.update { it.copy(busy = it.busy - id) }
            }
        }
    }

    private fun load() {
        if (loading) return
        loading = true
        viewModelScope.launch {
            _state.update { it.copy(loading = it.items.isEmpty(), error = null) }
            try {
                val sid = spaceId
                    ?: runCatching { prefs.inboxSpaceId() }.getOrNull()
                    ?: pages.ensureInbox().id.also { runCatching { prefs.inboxSpaceId(it) } }
                spaceId = sid
                val rows = pages.trash(sid)
                _state.update { it.copy(loading = false, items = rows, error = null) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { st ->
                    if (st.items.isEmpty()) {
                        st.copy(loading = false, error = e.message ?: "回收站加载失败")
                    } else {
                        st.copy(loading = false, message = "刷新失败：${e.message ?: "网络异常"}")
                    }
                }
            } finally {
                loading = false
            }
        }
    }
}
