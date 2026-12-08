package com.knowledgehub.feature.reader

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.auth.SessionManager
import com.knowledgehub.core.data.PageRepository
import com.knowledgehub.core.data.RecentPagesStore
import com.knowledgehub.core.datastore.AppPreferences
import com.knowledgehub.core.model.PageDetail
import com.knowledgehub.core.network.ApiException
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

data class ReaderUiState(
    val loading: Boolean = true,
    val page: PageDetail? = null,
    val error: String? = null,
)

@HiltViewModel
class ReaderViewModel @Inject constructor(
    private val repo: PageRepository,
    private val recentStore: RecentPagesStore,
    prefs: AppPreferences,
    private val session: SessionManager,
    savedStateHandle: SavedStateHandle,
) : ViewModel() {
    private val pageId: String = checkNotNull(savedStateHandle["pageId"])
    /** 回收站页面只读浏览：走专用端点，且不写最近阅读。 */
    val trash: Boolean = savedStateHandle.get<Boolean>("trash") == true

    val serverBase: String = prefs.serverBase.orEmpty()
    val apiBase: String = prefs.serverBase?.let { AppPreferences.apiBaseOf(it) }.orEmpty()

    private val _state = MutableStateFlow(ReaderUiState())
    val state: StateFlow<ReaderUiState> = _state.asStateFlow()

    init {
        load()
    }

    fun load() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null) }
            try {
                val page = if (trash) repo.trashedPage(pageId) else repo.page(pageId)
                if (!trash) recentStore.record(page)
                _state.update { it.copy(loading = false, page = page) }
            } catch (e: ApiException) {
                _state.update { it.copy(loading = false, error = e.message) }
            }
        }
    }

    fun accessToken(): String? = session.accessToken
}
