package com.knowledgehub.feature.search

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.data.SearchRepository
import com.knowledgehub.core.datastore.AppPreferences
import com.knowledgehub.core.datastore.AppPreferences.SearchHistoryEntry
import com.knowledgehub.core.model.SearchHit
import com.knowledgehub.core.network.ApiException
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

data class SearchUiState(
    val query: String = "",
    val searching: Boolean = false,
    val searched: Boolean = false,
    val items: List<SearchHit> = emptyList(),
    val nextCursor: String? = null,
    val hasMore: Boolean = false,
    val loadingMore: Boolean = false,
    val degraded: String? = null,
    val error: String? = null,
)

@HiltViewModel
class SearchViewModel @Inject constructor(
    private val repo: SearchRepository,
    private val prefs: AppPreferences,
) : ViewModel() {
    private val _state = MutableStateFlow(SearchUiState())
    val state: StateFlow<SearchUiState> = _state.asStateFlow()

    val history: StateFlow<List<SearchHistoryEntry>> = prefs.searchHistoryFlow()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), emptyList())

    private var job: Job? = null

    fun onQueryChange(value: String) {
        _state.update { it.copy(query = value) }
    }

    fun submit() {
        val query = _state.value.query.trim()
        if (query.isEmpty()) {
            _state.update { it.copy(error = "请输入关键词", items = emptyList(), searched = false) }
            return
        }
        viewModelScope.launch { prefs.recordSearch(query) }
        job?.cancel()
        job = viewModelScope.launch {
            _state.update { it.copy(searching = true, error = null, searched = true) }
            try {
                val page = repo.search(query, cursor = null)
                _state.update {
                    it.copy(
                        searching = false,
                        items = page.items,
                        nextCursor = page.nextCursor,
                        hasMore = page.hasMore,
                        degraded = page.degraded,
                    )
                }
            } catch (e: ApiException) {
                _state.update { it.copy(searching = false, error = e.message) }
            }
        }
    }

    fun applyHistory(query: String) {
        _state.update { it.copy(query = query) }
        submit()
    }

    fun removeHistory(query: String) {
        viewModelScope.launch { prefs.removeSearchHistory(query) }
    }

    fun clearHistory() {
        viewModelScope.launch { prefs.clearSearchHistory() }
    }

    fun loadMore() {
        val current = _state.value
        val cursor = current.nextCursor ?: return
        if (current.loadingMore || current.searching) return
        job = viewModelScope.launch {
            _state.update { it.copy(loadingMore = true, error = null) }
            try {
                val page = repo.search(current.query.trim(), cursor = cursor)
                _state.update {
                    it.copy(
                        loadingMore = false,
                        items = it.items + page.items,
                        nextCursor = page.nextCursor,
                        hasMore = page.hasMore,
                        degraded = page.degraded ?: it.degraded,
                    )
                }
            } catch (e: ApiException) {
                _state.update { it.copy(loadingMore = false, error = e.message) }
            }
        }
    }
}
