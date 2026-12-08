package com.knowledgehub.core.network

import com.knowledgehub.core.datastore.AppPreferences
import kotlinx.serialization.json.Json
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Response
import retrofit2.HttpException
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory
import okhttp3.MediaType.Companion.toMediaType
import java.io.IOException
import java.net.URI
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Qualifier
import javax.inject.Singleton

@Qualifier @Retention(AnnotationRetention.BINARY) annotation class RawClient
@Qualifier @Retention(AnnotationRetention.BINARY) annotation class AuthedClient
@Qualifier @Retention(AnnotationRetention.BINARY) annotation class RawApi

val KhJson: Json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    coerceInputValues = true
}

class ApiException(
    val code: String,
    override val message: String,
    val requestId: String? = null,
    val httpStatus: Int = 0,
    cause: Throwable? = null,
) : IOException(message, cause)

fun HttpException.toApiException(): ApiException {
    val body = runCatching { response()?.errorBody()?.string() }.getOrNull()
    val parsed = body?.let { runCatching { KhJson.decodeFromString<ApiErrorBody>(it) }.getOrNull() }?.error
    return ApiException(
        code = parsed?.code ?: "HTTP_${code()}",
        message = parsed?.message ?: message(),
        requestId = parsed?.requestId ?: response()?.headers()?.get("X-Request-Id"),
        httpStatus = code(),
        cause = this,
    )
}

suspend fun <T> apiCall(block: suspend () -> T): T = try {
    block()
} catch (e: HttpException) {
    throw e.toApiException()
} catch (e: ApiException) {
    throw e
} catch (e: IOException) {
    throw ApiException("NETWORK", "网络不可用：${e.message ?: "请检查服务器地址与连接"}", cause = e)
}

/** 把 Retrofit 相对路径拼到用户配置的服务器（含 /api/v1）上。 */
@Singleton
class ServerRewriteInterceptor @Inject constructor(private val prefs: AppPreferences) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val server = prefs.serverBase ?: throw IOException("尚未设置服务器地址")
        val apiBase = AppPreferences.apiBaseOf(server)
        val uri = runCatching { URI(apiBase) }.getOrNull() ?: throw IOException("服务器地址无效")
        val original = chain.request().url
        val isHttps = uri.scheme.equals("https", true)
        val port = if (uri.port > 0) uri.port else if (isHttps) 443 else 80
        val prefix = uri.path.orEmpty().trimEnd('/')
        val newUrl = original.newBuilder()
            .scheme(if (isHttps) "https" else "http")
            .host(uri.host)
            .port(port)
            .encodedPath(prefix + original.encodedPath)
            .build()
        return chain.proceed(chain.request().newBuilder().url(newUrl).build())
    }
}

@Singleton
class NetworkFactory @Inject constructor(
    private val rewrite: ServerRewriteInterceptor,
) {
    fun baseClient(readTimeoutSeconds: Long = 30): OkHttpClient =
        OkHttpClient.Builder()
            .addInterceptor(rewrite)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(readTimeoutSeconds, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .build()

    fun api(client: OkHttpClient): KhApi = createApi(client)

    fun createApi(client: OkHttpClient): KhApi =
        Retrofit.Builder()
            .baseUrl("http://kh.local/")
            .client(client)
            .addConverterFactory(KhJson.asConverterFactory("application/json".toMediaType()))
            .build()
            .create(KhApi::class.java)
}
