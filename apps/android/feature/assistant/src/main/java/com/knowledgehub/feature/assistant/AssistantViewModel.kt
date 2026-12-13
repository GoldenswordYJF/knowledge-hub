package com.knowledgehub.feature.assistant

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.knowledgehub.core.auth.SessionManager
import com.knowledgehub.core.data.AssistantRepository
import com.knowledgehub.core.datastore.AppPreferences
import com.knowledgehub.core.model.Citation
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.network.KhJson
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.UUID
import javax.inject.Inject

data class ChatMessage(
    val id: String,
    val role: String,
    val text: String,
    val citations: List<Citation> = emptyList(),
    val failed: Boolean = false,
)

data class AssistantUiState(
    val messages: List<ChatMessage> = emptyList(),
    val input: String = "",
    val streaming: Boolean = false,
    val resuming: Boolean = false,
    val expired: Boolean = false,
    val sessionId: String? = null,
    val streamId: String? = null,
    val model: String? = null,
)

@HiltViewModel
class AssistantViewModel @Inject constructor(
    private val repo: AssistantRepository,
    prefs: AppPreferences,
    private val session: SessionManager,
    savedStateHandle: SavedStateHandle,
) : ViewModel() {
    private val pageId: String? = savedStateHandle.get<String>("pageId")

    val apiBase: String = prefs.serverBase?.let { AppPreferences.apiBaseOf(it) }.orEmpty()

    private val _state = MutableStateFlow(AssistantUiState())
    val state: StateFlow<AssistantUiState> = _state.asStateFlow()

    private var streamJob: Job? = null

    val isPageScope: Boolean get() = pageId != null

    fun accessToken(): String? = session.accessToken

    fun onInputChange(value: String) {
        _state.update { it.copy(input = value) }
    }

    fun send() {
        val text = _state.value.input.trim()
        if (text.isEmpty() || _state.value.streaming) return
        val assistant = ChatMessage(UUID.randomUUID().toString(), "assistant", "")
        _state.update {
            it.copy(
                input = "",
                expired = false,
                messages = it.messages + ChatMessage(UUID.randomUUID().toString(), "user", text) + assistant,
            )
        }
        launchStream(text, assistant.id, UUID.randomUUID().toString())
    }

    /** 重新生成最后一条提问：保留用户消息，替换掉之后的回答。 */
    fun regenerate() {
        if (_state.value.streaming) return
        val messages = _state.value.messages
        val userIndex = messages.indexOfLast { it.role == "user" }
        if (userIndex < 0) return
        val question = messages[userIndex].text
        val assistant = ChatMessage(UUID.randomUUID().toString(), "assistant", "")
        _state.update {
            it.copy(
                expired = false,
                messages = messages.take(userIndex + 1) + assistant,
            )
        }
        launchStream(question, assistant.id, UUID.randomUUID().toString())
    }

    fun stop() {
        val streamId = _state.value.streamId
        streamJob?.cancel()
        streamJob = null
        _state.update { it.copy(streaming = false, resuming = false) }
        if (!streamId.isNullOrBlank()) {
            viewModelScope.launch { runCatching { repo.cancel(streamId) } }
        }
    }

    private fun launchStream(question: String, assistantId: String, clientRequestId: String) {
        streamJob?.cancel()
        _state.update { it.copy(streaming = true, resuming = false, streamId = null) }
        streamJob = viewModelScope.launch {
            var attempt = 0
            var lastEventId: String? = null
            var finished = false
            while (!finished) {
                if (lastEventId == null) {
                    updateMessage(assistantId) { it.copy(text = "", citations = emptyList(), failed = false) }
                }
                var terminal = false
                try {
                    val flow = if (pageId != null) {
                        repo.pageAsk(pageId, question, _state.value.sessionId, clientRequestId, lastEventId)
                    } else {
                        repo.chat(question, _state.value.sessionId, clientRequestId, lastEventId)
                    }
                    flow.collect { event ->
                        if (!event.id.isNullOrBlank()) lastEventId = event.id
                        when (event.event) {
                            "meta" -> onMeta(event.data)
                            "delta" -> {
                                val text = parseDelta(event.data)
                                if (text.isNotEmpty()) {
                                    updateMessage(assistantId) { it.copy(text = it.text + text) }
                                }
                            }
                            "citations" -> {
                                val citations = parseCitations(event.data)
                                if (citations.isNotEmpty()) {
                                    updateMessage(assistantId) { it.copy(citations = citations) }
                                }
                            }
                            "done" -> {
                                terminal = true
                                finished = true
                            }
                            "error" -> {
                                terminal = true
                                finished = true
                                val message = parseErrorMessage(event.data)
                                updateMessage(assistantId) { it.copy(failed = true, text = it.text.ifBlank { message }) }
                            }
                        }
                    }
                } catch (e: ApiException) {
                    when {
                        e.httpStatus == 410 -> {
                            finished = true
                            _state.update { it.copy(expired = true) }
                            updateMessage(assistantId) { it.copy(failed = true, text = it.text.ifBlank { e.message }) }
                        }
                        e.httpStatus == 429 -> {
                            finished = true
                            updateMessage(assistantId) { it.copy(failed = true, text = it.text.ifBlank { "请求过于频繁，请稍后再试" }) }
                        }
                        e.httpStatus in 400..499 -> {
                            finished = true
                            updateMessage(assistantId) { it.copy(failed = true, text = it.text.ifBlank { e.message }) }
                        }
                    }
                }
                if (finished || terminal) break
                if (attempt >= 5) {
                    updateMessage(assistantId) { it.copy(failed = true, text = it.text.ifBlank { "网络中断，未能继续" }) }
                    break
                }
                _state.update { it.copy(resuming = true) }
                delay(minOf(30_000L, 1_000L shl attempt))
                attempt++
            }
            _state.update { it.copy(streaming = false, resuming = false) }
        }
    }

    private fun onMeta(data: String) {
        val obj = runCatching { KhJson.parseToJsonElement(data).jsonObject }.getOrNull() ?: return
        _state.update {
            it.copy(
                sessionId = obj["sessionId"]?.stringOrNull() ?: it.sessionId,
                streamId = obj["streamId"]?.stringOrNull() ?: it.streamId,
                model = obj["model"]?.stringOrNull() ?: it.model,
            )
        }
    }

    private fun parseDelta(data: String): String {
        val obj = runCatching { KhJson.parseToJsonElement(data).jsonObject }.getOrNull() ?: return ""
        return obj["text"]?.stringOrNull().orEmpty()
    }

    private fun parseErrorMessage(data: String): String {
        val obj = runCatching { KhJson.parseToJsonElement(data).jsonObject }.getOrNull() ?: return "回答生成失败"
        return obj["message"]?.stringOrNull() ?: "回答生成失败"
    }

    private fun parseCitations(data: String): List<Citation> {
        val obj = runCatching { KhJson.parseToJsonElement(data).jsonObject }.getOrNull() ?: return emptyList()
        val array = runCatching { obj["items"]?.jsonArray }.getOrNull() ?: return emptyList()
        return array.mapNotNull { element ->
            val item = runCatching { element.jsonObject }.getOrNull() ?: return@mapNotNull null
            val chunkId = item["chunkId"]?.stringOrNull() ?: return@mapNotNull null
            val pageId = item["pageId"]?.stringOrNull() ?: return@mapNotNull null
            Citation(
                chunkId = chunkId,
                pageId = pageId,
                title = item["title"]?.stringOrNull().orEmpty(),
                anchor = item["anchor"]?.let { anchor ->
                    when (anchor) {
                        is JsonPrimitive -> anchor.contentOrNull
                        else -> anchor.toString()
                    }
                },
                snippet = item["snippet"]?.stringOrNull().orEmpty(),
            )
        }
    }

    private fun updateMessage(id: String, transform: (ChatMessage) -> ChatMessage) {
        _state.update { current ->
            current.copy(messages = current.messages.map { if (it.id == id) transform(it) else it })
        }
    }

    private fun kotlinx.serialization.json.JsonElement?.stringOrNull(): String? = runCatching {
        this?.jsonPrimitive?.contentOrNull
    }.getOrNull()
}
