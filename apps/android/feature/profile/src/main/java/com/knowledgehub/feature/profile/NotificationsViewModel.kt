package com.knowledgehub.feature.profile

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.data.NotificationRepository
import com.knowledgehub.core.model.NotificationInfo
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

@HiltViewModel
class NotificationsViewModel @Inject constructor(
    private val repo: NotificationRepository,
    savedStateHandle: SavedStateHandle,
) : ViewModel() {

    val items: StateFlow<List<NotificationInfo>> = repo.items
    val unread: StateFlow<Int> = repo.unread
    val highlightId: String? = savedStateHandle["highlight"]

    private val _refreshing = MutableStateFlow(false)
    val refreshing: StateFlow<Boolean> = _refreshing.asStateFlow()

    private val _message = MutableStateFlow<String?>(null)
    val message: StateFlow<String?> = _message.asStateFlow()

    init {
        refresh()
    }

    fun refresh() {
        if (_refreshing.value) return
        viewModelScope.launch {
            _refreshing.value = true
            val ok = repo.refresh(limit = 50)
            _refreshing.value = false
            if (!ok && items.value.isEmpty()) _message.value = "通知加载失败，请检查网络"
        }
    }

    fun markRead(id: String) {
        viewModelScope.launch { runCatching { repo.markRead(id) } }
    }

    fun notice(text: String) {
        _message.value = text
    }

    fun consumeMessage() {
        _message.value = null
    }
}
