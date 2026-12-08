package com.knowledgehub.core.data

import com.knowledgehub.core.model.ClientConfig
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.apiCall
import com.knowledgehub.core.network.toModel
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** GET /client/config：公开、可缓存 1 h；失败时沿用上次结果（版本门禁不因网络抖动误判）。 */
@Singleton
class ConfigRepository @Inject constructor(private val api: KhApi) {
    private val _config = MutableStateFlow<ClientConfig?>(null)
    val config: StateFlow<ClientConfig?> = _config.asStateFlow()

    @Volatile
    private var fetchedAt = 0L

    suspend fun refresh(force: Boolean = false): ClientConfig? {
        val cached = _config.value
        if (!force && cached != null && System.currentTimeMillis() - fetchedAt < TTL_MS) return cached
        return try {
            val config = apiCall { api.clientConfig() }.toModel()
            _config.value = config
            fetchedAt = System.currentTimeMillis()
            config
        } catch (_: ApiException) {
            cached
        }
    }

    private companion object {
        const val TTL_MS = 60L * 60 * 1000
    }
}
