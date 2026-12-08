package com.knowledgehub.feature.profile

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.auth.SessionManager
import com.knowledgehub.core.model.DeviceInfo
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.toModel
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class DevicesUiState(
    val loading: Boolean = true,
    val devices: List<DeviceInfo> = emptyList(),
    val busy: Boolean = false,
    val message: String? = null,
    val signedOut: Boolean = false,
)

@HiltViewModel
class DeviceListViewModel @Inject constructor(
    private val api: KhApi,
    private val session: SessionManager,
) : ViewModel() {

    private val _state = MutableStateFlow(DevicesUiState())
    val state: StateFlow<DevicesUiState> = _state.asStateFlow()

    init {
        refresh()
    }

    fun refresh() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true) }
            try {
                val devices = api.devices().map { it.toModel() }
                _state.update { it.copy(loading = false, devices = devices) }
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, message = describe(e)) }
            }
        }
    }

    fun revoke(device: DeviceInfo) {
        if (_state.value.busy) return
        viewModelScope.launch {
            _state.update { it.copy(busy = true) }
            try {
                api.revokeDevice(device.id)
                if (device.current) {
                    session.authLost()
                    _state.update { it.copy(busy = false, signedOut = true) }
                } else {
                    _state.update { it.copy(busy = false, message = "已注销「${device.deviceName ?: device.id}」") }
                    refresh()
                }
            } catch (e: Exception) {
                _state.update { it.copy(busy = false, message = describe(e)) }
            }
        }
    }

    fun revokeAll() {
        if (_state.value.busy) return
        viewModelScope.launch {
            _state.update { it.copy(busy = true) }
            try {
                api.revokeAllDevices()
                session.authLost()
                _state.update { it.copy(busy = false, signedOut = true) }
            } catch (e: Exception) {
                _state.update { it.copy(busy = false, message = describe(e)) }
            }
        }
    }

    fun consumeMessage() {
        _state.update { it.copy(message = null) }
    }

    private fun describe(e: Exception): String = when (e) {
        is ApiException -> e.message + (e.requestId?.let { "（requestId $it）" } ?: "")
        else -> e.message ?: "操作失败"
    }
}
