package com.knowledgehub.core.data

import com.knowledgehub.core.network.ChatRequest
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.KhJson
import com.knowledgehub.core.network.PageAskRequest
import com.knowledgehub.core.network.apiCall
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.encodeToString
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class AssistantRepository @Inject constructor(
    private val sse: SseClient,
    private val api: KhApi,
) {

    fun chat(
        message: String,
        sessionId: String?,
        clientRequestId: String,
        lastEventId: String?,
        spaceIds: List<String>? = null,
    ): Flow<SseEvent> {
        val body = ChatRequest(
            sessionId = sessionId,
            spaceIds = spaceIds,
            message = message,
            clientRequestId = clientRequestId,
        )
        return sse.post("/ai/chat", KhJson.encodeToString(body), lastEventId)
    }

    fun pageAsk(
        pageId: String,
        message: String,
        sessionId: String?,
        clientRequestId: String,
        lastEventId: String?,
    ): Flow<SseEvent> {
        val body = PageAskRequest(
            pageId = pageId,
            sessionId = sessionId,
            message = message,
            clientRequestId = clientRequestId,
        )
        return sse.post("/ai/page-ask", KhJson.encodeToString(body), lastEventId)
    }

    suspend fun cancel(streamId: String) {
        apiCall { api.cancelStream(streamId) }
    }
}
