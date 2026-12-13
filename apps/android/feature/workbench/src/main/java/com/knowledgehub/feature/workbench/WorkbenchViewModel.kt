package com.knowledgehub.feature.workbench

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.auth.SessionManager
import com.knowledgehub.core.data.PageRepository
import com.knowledgehub.core.data.RecentPagesStore
import com.knowledgehub.core.data.SyncRepository
import com.knowledgehub.core.model.Space
import com.knowledgehub.core.network.ApiException
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

data class WorkbenchUiState(
    val loading: Boolean = true,
    val userName: String = "",
    val spaces: List<Space> = emptyList(),
    val recent: List<RecentPagesStore.Recent> = emptyList(),
    val error: String? = null,
)

@HiltViewModel
class WorkbenchViewModel @Inject constructor(
    private val repo: PageRepository,
    private val recentStore: RecentPagesStore,
    private val sync: SyncRepository,
    session: SessionManager,
) : ViewModel() {

    private val _state = MutableStateFlow(WorkbenchUiState(userName = session.user.value?.name.orEmpty()))
    val state: StateFlow<WorkbenchUiState> = _state.asStateFlow()

    init {
        refresh()
    }

    fun refresh() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null) }
            try {
                val spaces = repo.spaces()
                _state.update {
                    it.copy(loading = false, spaces = spaces, recent = recentStore.list())
                }
                launch { syncAndPruneRecent() }
            } catch (e: ApiException) {
                _state.update { it.copy(loading = false, error = e.message) }
            }
        }
    }

    fun syncNow() {
        viewModelScope.launch { syncAndPruneRecent() }
    }

    /** 以服务端为准剔除已删除/无权访问的页面，再补一次增量同步。 */
    private suspend fun syncAndPruneRecent() {
        pruneRecent()
        sync.syncAll()
    }

    private suspend fun pruneRecent() {
        val current = recentStore.list()
        _state.update { it.copy(recent = current) }
        if (current.isEmpty()) return
        val gone = coroutineScope {
            current.map { item ->
                async { item.id.takeIf { repo.pageGone(it) == true } }
            }.awaitAll()
        }.filterNotNull()
        if (gone.isEmpty()) return
        recentStore.remove(gone)
        val remaining = current.filterNot { it.id in gone }
        _state.update { it.copy(recent = remaining) }
    }
}
