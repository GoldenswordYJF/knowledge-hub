package com.knowledgehub.core.data

import com.knowledgehub.core.network.ApiErrorBody
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.network.AuthedClient
import com.knowledgehub.core.network.KhJson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.flowOn
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import javax.inject.Inject
import javax.inject.Singleton

data class SseEvent(val id: String?, val event: String, val data: String)

/**
 * 自写 SSE 解析：POST + Bearer + Last-Event-ID，行缓冲按 event/id/data 聚合。
 * baseUrl 走 kh.local 占位，由 ServerRewriteInterceptor 切到用户服务器。
 */
@Singleton
class SseClient @Inject constructor(@AuthedClient private val client: OkHttpClient) {

    fun post(path: String, jsonBody: String, lastEventId: String? = null): Flow<SseEvent> = channelFlow {
        val request = Request.Builder()
            .url("http://kh.local$path")
            .post(jsonBody.toRequestBody(JSON))
            .apply { lastEventId?.takeIf { it.isNotBlank() }?.let { header("Last-Event-ID", it) } }
            .build()
        val call = client.newCall(request)
        var response: Response? = null
        try {
            response = call.execute()
            if (!response.isSuccessful) {
                val text = runCatching { response.body?.string() }.getOrNull().orEmpty()
                val parsed = runCatching { KhJson.decodeFromString<ApiErrorBody>(text).error }.getOrNull()
                throw ApiException(
                    code = parsed?.code ?: "HTTP_${response.code}",
                    message = parsed?.message ?: "请求失败（${response.code}）",
                    requestId = parsed?.requestId ?: response.header("X-Request-Id"),
                    httpStatus = response.code,
                )
            }
            val source = response.body?.source() ?: throw ApiException("SSE_EMPTY", "服务器未返回数据流")
            var id: String? = null
            var event = "message"
            val data = StringBuilder()
            while (true) {
                val line = source.readUtf8Line() ?: break
                when {
                    line.isEmpty() -> {
                        if (data.isNotEmpty()) {
                            send(SseEvent(id, event, data.toString()))
                            data.setLength(0)
                        }
                        id = null
                        event = "message"
                    }
                    line.startsWith(":") -> Unit
                    line.startsWith("id:") -> id = line.substring(3).trim()
                    line.startsWith("event:") -> event = line.substring(6).trim()
                    line.startsWith("data:") -> {
                        if (data.isNotEmpty()) data.append('\n')
                        data.append(line.substring(5).trimStart())
                    }
                }
            }
            if (data.isNotEmpty()) send(SseEvent(id, event, data.toString()))
        } catch (e: IOException) {
            throw ApiException("NETWORK", "网络中断：${e.message ?: "连接失败"}", cause = e)
        } finally {
            runCatching { call.cancel() }
            runCatching { response?.close() }
        }
    }.flowOn(Dispatchers.IO)

    private companion object {
        val JSON = "application/json; charset=utf-8".toMediaType()
    }
}
