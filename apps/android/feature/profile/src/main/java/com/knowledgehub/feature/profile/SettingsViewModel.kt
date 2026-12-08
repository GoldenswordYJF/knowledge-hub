package com.knowledgehub.feature.profile

import android.content.Context
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.auth.SessionManager
import com.knowledgehub.core.data.NotificationRepository
import com.knowledgehub.core.data.SyncRepository
import com.knowledgehub.core.datastore.AppPreferences
import com.knowledgehub.core.network.ApiException
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import java.io.File
import javax.inject.Inject
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

data class SettingsUiState(
    val server: String = "",
    val dark: Boolean = false,
    val screenshotProtect: Boolean = false,
    val wifiOnly: Boolean = false,
    val historyRetention: Int = AppPreferences.HISTORY_DAYS_DEFAULT,
    val cacheBytes: Long = 0,
    val busy: Boolean = false,
    val message: String? = null,
)

@HiltViewModel
class SettingsViewModel @Inject constructor(
    private val prefs: AppPreferences,
    private val session: SessionManager,
    private val sync: SyncRepository,
    private val notifications: NotificationRepository,
    @ApplicationContext private val context: Context,
) : ViewModel() {

    private val _state = MutableStateFlow(SettingsUiState(server = prefs.serverBase.orEmpty()))
    val state: StateFlow<SettingsUiState> = _state.asStateFlow()

    init {
        viewModelScope.launch { prefs.darkModeFlow().collect { on -> _state.update { it.copy(dark = on) } } }
        viewModelScope.launch {
            prefs.screenshotProtectFlow().collect { on -> _state.update { it.copy(screenshotProtect = on) } }
        }
        viewModelScope.launch { prefs.wifiOnlyUploadFlow().collect { on -> _state.update { it.copy(wifiOnly = on) } } }
        viewModelScope.launch {
            prefs.historyRetentionDaysFlow().collect { days -> _state.update { it.copy(historyRetention = days) } }
        }
        viewModelScope.launch { _state.update { it.copy(cacheBytes = cacheSize()) } }
    }

    fun setDark(on: Boolean) {
        viewModelScope.launch { prefs.darkMode(on) }
    }

    fun setScreenshotProtect(on: Boolean) {
        viewModelScope.launch { prefs.screenshotProtect(on) }
    }

    fun setWifiOnly(on: Boolean) {
        viewModelScope.launch { prefs.wifiOnlyUpload(on) }
    }

    fun setHistoryRetention(days: Int) {
        viewModelScope.launch { prefs.setHistoryRetentionDays(days) }
    }

    fun changeServer(raw: String, onDone: (String?) -> Unit) {
        viewModelScope.launch {
            _state.update { it.copy(busy = true) }
            runCatching { session.changeServer(raw) }
                .onSuccess {
                    _state.update { it.copy(busy = false) }
                    onDone(null)
                }
                .onFailure { error ->
                    _state.update { it.copy(busy = false) }
                    onDone((error as? ApiException)?.message ?: "服务器地址格式不正确")
                }
        }
    }

    fun clearCache() {
        if (_state.value.busy) return
        viewModelScope.launch {
            _state.update { it.copy(busy = true) }
            runCatching { sync.wipe() }
            notifications.clear()
            _state.update { it.copy(busy = false, cacheBytes = cacheSize(), message = "本地缓存已清除") }
        }
    }

    fun consumeMessage() {
        _state.update { it.copy(message = null) }
    }

    private suspend fun cacheSize(): Long = withContext(Dispatchers.IO) {
        val db = context.getDatabasePath("kh-cache.db")
        val files = listOf(db, File("${db.path}-wal"), File("${db.path}-shm"))
            .plus(File(context.filesDir, "datastore/kh_prefs.preferences_pb"))
        files.sumOf { runCatching { it.length() }.getOrDefault(0L) }
    }
}
