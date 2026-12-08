package com.knowledgehub.core.auth

import com.knowledgehub.core.datastore.AppPreferences
import com.knowledgehub.core.model.AuthUser
import com.knowledgehub.core.model.DeviceSession
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.network.DeviceLoginRequest
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.RawApi
import com.knowledgehub.core.network.RefreshRequest
import com.knowledgehub.core.network.apiCall
import com.knowledgehub.core.network.toModel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import retrofit2.HttpException
import javax.inject.Inject
import javax.inject.Singleton

sealed interface SessionEvent {
    data object AuthLost : SessionEvent
}

enum class InitResult { READY, NEED_LOGIN, NEED_SERVER }

private sealed interface RefreshOutcome {
    data class Ok(val token: String) : RefreshOutcome
    /** 网络不可达/服务端 5xx：会话仍有效，离线读缓存，不登出。 */
    data object Unreachable : RefreshOutcome
    /** 服务端明确拒绝（400/401/403）：会话失效。 */
    data object Rejected : RefreshOutcome
}

@Singleton
class SessionManager @Inject constructor(
    @RawApi private val rawApi: KhApi,
    private val vault: TokenVault,
    private val prefs: AppPreferences,
) {
    private val _user = MutableStateFlow<AuthUser?>(null)
    val user: StateFlow<AuthUser?> = _user

    private val _events = MutableSharedFlow<SessionEvent>(extraBufferCapacity = 4)
    val events: SharedFlow<SessionEvent> = _events

    @Volatile
    var accessToken: String? = null
        private set

    private val lock = Any()

    suspend fun initialize(): InitResult {
        prefs.load()
        if (prefs.serverBase == null) return InitResult.NEED_SERVER
        val stored = vault.load() ?: return InitResult.NEED_LOGIN
        _user.value = stored.user
        prefs.saveUser(stored.user.toStored())
        if (stored.accessExpiresAt > System.currentTimeMillis() + 60_000) {
            accessToken = stored.accessToken
            return InitResult.READY
        }
        // 离线时刷新可能等到超时，放 IO 线程避免拖住启动页
        return when (val outcome = withContext(Dispatchers.IO) { refreshSync(failedToken = null) }) {
            is RefreshOutcome.Ok -> InitResult.READY
            // 离线冷启动：沿用旧令牌先读本地缓存，联网后 401 再刷新
            RefreshOutcome.Unreachable -> {
                accessToken = stored.accessToken
                InitResult.READY
            }
            RefreshOutcome.Rejected, null -> InitResult.NEED_LOGIN
        }
    }

    /** 登录成功才记住地址与令牌；失败不落盘。 */
    suspend fun login(server: String, email: String, password: String, deviceName: String?): AuthUser {
        val normalized = AppPreferences.normalizeServer(server)
            ?: throw ApiException("SERVER_INVALID", "服务器地址需以 http:// 或 https:// 开头")
        prefs.setTransientServer(normalized)
        val session = try {
            apiCall {
                rawApi.deviceLogin(
                    DeviceLoginRequest(email.trim(), password, deviceName?.takeIf { it.isNotBlank() }, platform = "android"),
                )
            }
        } catch (e: Exception) {
            throw if (e is ApiException) e else ApiException("LOGIN_FAILED", "登录失败：${e.message}")
        }
        persist(session.toModel())
        prefs.saveUser(session.toModel().user.toStored())
        prefs.rememberServer(normalized)
        return session.toModel().user
    }

    /** 401 时调用：若别的线程已刷新则直接返回新令牌，否则单飞刷新。 */
    fun refreshAfter401(failedToken: String?): String? = when (val outcome = refreshSync(failedToken)) {
        is RefreshOutcome.Ok -> outcome.token
        RefreshOutcome.Rejected -> {
            authLost()
            null
        }
        // 离线刷新失败不等于会话失效：保持登录，交给调用方回退本地缓存
        RefreshOutcome.Unreachable, null -> null
    }

    fun accessForRequest(): String? {
        accessToken?.let { return it }
        return when (val outcome = refreshSync(null)) {
            is RefreshOutcome.Ok -> outcome.token
            RefreshOutcome.Rejected -> {
                authLost()
                null
            }
            RefreshOutcome.Unreachable, null -> null
        }
    }

    fun authLost() {
        vault.clear()
        accessToken = null
        _user.value = null
        _events.tryEmit(SessionEvent.AuthLost)
    }

    suspend fun logout() {
        val stored = vault.load()
        if (stored != null) {
            runCatching { rawApi.deviceLogout(RefreshRequest(stored.refreshToken)) }
        }
        vault.clear()
        accessToken = null
        _user.value = null
        prefs.clearUser()
    }

    suspend fun changeServer(server: String) {
        val normalized = AppPreferences.normalizeServer(server)
            ?: throw ApiException("SERVER_INVALID", "服务器地址格式不正确")
        vault.clear()
        accessToken = null
        _user.value = null
        prefs.clearUser()
        prefs.rememberServer(normalized)
    }

    private fun refreshSync(failedToken: String?): RefreshOutcome? = synchronized(lock) {
        val current = accessToken
        if (failedToken != null && current != null && current != failedToken) {
            return RefreshOutcome.Ok(current)
        }
        val stored = vault.load() ?: return null
        val result = try {
            runBlocking { rawApi.deviceRefresh(RefreshRequest(stored.refreshToken)) }
        } catch (e: HttpException) {
            return if (e.code() in REJECTED_STATUS) RefreshOutcome.Rejected else RefreshOutcome.Unreachable
        } catch (e: Exception) {
            // IOException（断网/超时）与解析异常一律按“暂时不可达”处理
            return RefreshOutcome.Unreachable
        }
        val model = result.toModel()
        persist(model)
        return RefreshOutcome.Ok(model.accessToken)
    }

    private fun persist(session: DeviceSession) {
        vault.save(session)
        accessToken = session.accessToken
        _user.value = session.user
    }

    private fun AuthUser.toStored() = AppPreferences.StoredUser(
        id = id,
        name = name,
        email = email,
        isAdmin = isSystemAdmin,
    )

    private companion object {
        val REJECTED_STATUS = setOf(400, 401, 403)
    }
}
