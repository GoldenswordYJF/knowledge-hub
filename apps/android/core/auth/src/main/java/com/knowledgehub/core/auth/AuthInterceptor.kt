package com.knowledgehub.core.auth

import okhttp3.Interceptor
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import javax.inject.Inject
import javax.inject.Singleton

/** Bearer 注入 + 401 单飞刷新 + 原请求重放一次（刷新失败则通知全局回登录）。 */
@Singleton
class AuthInterceptor @Inject constructor(private val session: SessionManager) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val token = session.accessForRequest()
        var request = chain.request()
        if (token != null) request = request.newBuilder().header("Authorization", "Bearer $token").build()
        val response = chain.proceed(request)
        if (response.code != 401 || token == null) return response

        val contentType = response.body?.contentType()
        val body = runCatching { response.body?.bytes() }.getOrNull()
        response.close()
        val fresh = session.refreshAfter401(token)
        // 刷新失败可能只是离线（会话仍有效）：由 SessionManager 判定是否 AuthLost，这里不再插一刀
        if (fresh == null) {
            return response.newBuilder()
                .body((body ?: ByteArray(0)).toResponseBody(contentType))
                .build()
        }
        return chain.proceed(request.newBuilder().header("Authorization", "Bearer $fresh").build())
    }
}
