package com.knowledgehub.feature.space

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.data.PageRepository
import com.knowledgehub.core.model.Space
import com.knowledgehub.core.network.ApiException
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

data class SpaceListUiState(
    val loading: Boolean = true,
    val spaces: List<Space> = emptyList(),
    val error: String? = null,
)

@HiltViewModel
class SpaceListViewModel @Inject constructor(private val repo: PageRepository) : ViewModel() {
    private val _state = MutableStateFlow(SpaceListUiState())
    val state: StateFlow<SpaceListUiState> = _state.asStateFlow()

    init {
        refresh()
    }

    fun refresh() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null) }
            try {
                _state.update { it.copy(loading = false, spaces = repo.spaces()) }
            } catch (e: ApiException) {
                _state.update { it.copy(loading = false, error = e.message) }
            }
        }
    }
}
