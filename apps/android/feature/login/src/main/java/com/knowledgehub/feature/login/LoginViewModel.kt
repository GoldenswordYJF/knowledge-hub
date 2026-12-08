package com.knowledgehub.feature.login

import android.os.Build
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.auth.SessionManager
import com.knowledgehub.core.datastore.AppPreferences
import com.knowledgehub.core.network.ApiException
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class LoginUiState(
    val server: String = "",
    val email: String = "",
    val password: String = "",
    val deviceName: String = Build.MODEL ?: "Android",
    val serverError: ServerValidation.Reason? = null,
    val emailError: Boolean = false,
    val passwordError: Boolean = false,
    val message: String? = null,
    val loading: Boolean = false,
    val loggedIn: Boolean = false,
)

@HiltViewModel
class LoginViewModel @Inject constructor(
    private val session: SessionManager,
    private val prefs: AppPreferences,
) : ViewModel() {

    private val _state = MutableStateFlow(LoginUiState())
    val state: StateFlow<LoginUiState> = _state.asStateFlow()

    init {
        viewModelScope.launch {
            prefs.load()
            prefs.serverBase?.let { remembered ->
                _state.update { if (it.server.isBlank()) it.copy(server = remembered) else it }
            }
        }
    }

    fun onServerChange(value: String) {
        _state.update { it.copy(server = value, serverError = null) }
    }

    fun onEmailChange(value: String) {
        _state.update { it.copy(email = value, emailError = false) }
    }

    fun onPasswordChange(value: String) {
        _state.update { it.copy(password = value, passwordError = false) }
    }

    fun onDeviceNameChange(value: String) {
        _state.update { it.copy(deviceName = value) }
    }

    fun onLogin() {
        val current = _state.value
        if (current.loading) return
        val server = validateServerAddress(current.server)
        val emailError = current.email.isBlank()
        val passwordError = current.password.isBlank()
        if (server is ServerValidation.Invalid || emailError || passwordError) {
            _state.update {
                it.copy(
                    serverError = (server as? ServerValidation.Invalid)?.reason,
                    emailError = emailError,
                    passwordError = passwordError,
                )
            }
            return
        }
        val normalized = (server as ServerValidation.Valid).normalized
        _state.update { it.copy(loading = true) }
        viewModelScope.launch {
            try {
                session.login(normalized, current.email, current.password, current.deviceName)
                _state.update { it.copy(loading = false, loggedIn = true) }
            } catch (e: ApiException) {
                val suffix = e.requestId?.let { "（requestId $it）" }.orEmpty()
                _state.update { it.copy(loading = false, message = e.message + suffix) }
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, message = "登录失败：${e.message}") }
            }
        }
    }

    fun consumeMessage() {
        _state.update { it.copy(message = null) }
    }
}
