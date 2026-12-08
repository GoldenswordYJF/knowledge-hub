package com.knowledgehub.feature.space

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.data.PageRepository
import com.knowledgehub.core.model.PageSummary
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.ui.PAGE_CATEGORY_ORDER
import com.knowledgehub.core.ui.pageCategoryLabel
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

data class SpaceGroup(
    val label: String,
    val pages: List<PageSummary>,
    val expanded: Boolean,
)

data class SpaceUiState(
    val loading: Boolean = true,
    val spaceName: String = "空间",
    val groups: List<SpaceGroup> = emptyList(),
    val error: String? = null,
)

@HiltViewModel
class SpaceViewModel @Inject constructor(
    private val repo: PageRepository,
    savedStateHandle: SavedStateHandle,
) : ViewModel() {
    val spaceId: String = checkNotNull(savedStateHandle["spaceId"])

    private val _state = MutableStateFlow(SpaceUiState())
    val state: StateFlow<SpaceUiState> = _state.asStateFlow()

    private var pages: List<PageSummary> = emptyList()
    private val closedGroups = mutableSetOf<String>()

    /** 页面每次回到前台（含从编辑器返回）都刷新，保证新建/删除后的目录一致。 */
    fun refresh() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null) }
            try {
                val spaces = repo.spaces()
                pages = repo.pages(spaceId)
                val name = spaces.firstOrNull { it.id == spaceId }?.name ?: "空间"
                _state.update { it.copy(loading = false, spaceName = name) }
                rebuildGroups()
            } catch (e: ApiException) {
                _state.update { it.copy(loading = false, error = e.message) }
            }
        }
    }

    fun toggleGroup(label: String) {
        if (!closedGroups.remove(label)) closedGroups += label
        rebuildGroups()
    }

    private fun rebuildGroups() {
        val byLabel = pages.filter { it.type != "folder" }.groupBy { categoryOf(it) }
        val ordered = PAGE_CATEGORY_ORDER.mapNotNull { label ->
            byLabel[label]?.let { SpaceGroup(label, it, label !in closedGroups) }
        } + byLabel.filterKeys { it !in PAGE_CATEGORY_ORDER }
            .map { (label, list) -> SpaceGroup(label, list, label !in closedGroups) }
        _state.update { it.copy(groups = ordered) }
    }

    private fun categoryOf(page: PageSummary): String =
        pageCategoryLabel(page.type, page.title, page.filename, page.mime)
}
