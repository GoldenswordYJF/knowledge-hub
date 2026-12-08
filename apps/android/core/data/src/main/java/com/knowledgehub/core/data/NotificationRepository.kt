package com.knowledgehub.core.data

import androidx.room.withTransaction
import com.knowledgehub.core.database.KhDatabase
import com.knowledgehub.core.database.NotificationDao
import com.knowledgehub.core.database.NotificationEntity
import com.knowledgehub.core.model.NotificationInfo
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.apiCall
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import javax.inject.Inject
import javax.inject.Singleton

/** 站内通知轮询（capabilities.push=false 时的降级路径）；payload 字段按类型映射，不假设顶层结构。 */
@Singleton
class NotificationRepository @Inject constructor(
    private val api: KhApi,
    private val db: KhDatabase,
    private val dao: NotificationDao,
) {
    private val _items = MutableStateFlow<List<NotificationInfo>>(emptyList())
    val items: StateFlow<List<NotificationInfo>> = _items.asStateFlow()

    private val _unread = MutableStateFlow(0)
    val unread: StateFlow<Int> = _unread.asStateFlow()

    suspend fun warm() {
        val rows = runCatching { dao.all() }.getOrDefault(emptyList())
        publish(rows)
    }

    suspend fun refresh(limit: Int = 30): Boolean = try {
        val result = apiCall { api.notifications(limit = limit) }
        val rows = result.items.map { row ->
            val payload = row.payload?.let { runCatching { it.jsonObject }.getOrNull() }
            NotificationEntity(
                id = row.id,
                type = row.type,
                title = notificationTitle(row.type, payload),
                message = notificationMessage(row.type, payload),
                pageId = payload.string("pageId"),
                read = row.readAt != null,
                createdAt = row.createdAt,
            )
        }
        db.withTransaction {
            dao.deleteAll()
            if (rows.isNotEmpty()) dao.upsertAll(rows)
        }
        _items.value = rows.sortedByDescending { it.createdAt.orEmpty() }.map { it.toModel() }
        _unread.value = result.unread
        true
    } catch (_: ApiException) {
        false
    }

    suspend fun markRead(id: String) {
        val wasUnread = _items.value.firstOrNull { it.id == id }?.read == false
        apiCall { api.markNotificationRead(id) }
        dao.markRead(id)
        _items.update { list -> list.map { if (it.id == id) it.copy(read = true) else it } }
        if (wasUnread) _unread.update { (it - 1).coerceAtLeast(0) }
    }

    suspend fun clear() {
        runCatching { dao.deleteAll() }
        _items.value = emptyList()
        _unread.value = 0
    }

    private fun publish(rows: List<NotificationEntity>) {
        _items.value = rows.sortedByDescending { it.createdAt.orEmpty() }.map { it.toModel() }
        _unread.value = rows.count { !it.read }
    }

}

private fun NotificationEntity.toModel() =
    NotificationInfo(id, type, title, message, pageId, read, createdAt)

private fun notificationTitle(type: String, payload: JsonObject?): String = when {
    type == "job.failed" -> payload.string("title")?.let { "入库失败：《$it》" } ?: "入库失败"
    type == "approval.approved" -> "审批通过"
    type == "approval.rejected" -> "审批驳回"
    type == "approval.revoked" -> "审批撤销"
    type == "approval.expired" -> "审批过期"
    type == "health.warn" -> "系统告警"
    else -> payload.string("title") ?: payload.string("summary") ?: "通知"
}

private fun notificationMessage(type: String, payload: JsonObject?): String? = when (type) {
    "health.warn" -> payload.string("summary")
        ?: (payload?.get("warnings") as? JsonArray)?.joinToString("；") { (it as? JsonPrimitive)?.contentOrNull.orEmpty() }
            ?.takeIf { it.isNotBlank() }
    else -> payload.string("message") ?: payload.string("summary")
}

private fun JsonObject?.string(key: String): String? =
    (this?.get(key) as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
