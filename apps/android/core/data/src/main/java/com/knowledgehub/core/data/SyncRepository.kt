package com.knowledgehub.core.data

import androidx.room.withTransaction
import com.knowledgehub.core.database.KhDatabase
import com.knowledgehub.core.database.SyncStateEntity
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.SyncBootstrapRequest
import com.knowledgehub.core.network.SyncItemDto
import com.knowledgehub.core.network.apiCall
import com.knowledgehub.core.network.toModel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import javax.inject.Inject
import javax.inject.Singleton

/**
 * C5 离线增量同步：bootstrap 快照 → changes 增量；事务落 Room 并推进游标。
 * 409 ACL_CHANGED / 410 CURSOR_EXPIRED 清空间缓存后全量重建（草稿表不动）。
 */
@Singleton
class SyncRepository @Inject constructor(
    private val db: KhDatabase,
    private val api: KhApi,
    private val outbox: InboxOutboxRepository,
) {
    private val mutex = Mutex()

    suspend fun syncAll() = mutex.withLock {
        val spaces = runCatching { api.spaces().map { it.toModel() } }.getOrNull() ?: return@withLock
        val visible = spaces.mapTo(HashSet()) { it.id }
        val revoked = db.spaceDao().all().map { it.id }.filter { it !in visible }
        for (spaceId in revoked) clearSpaceCache(spaceId)
        if (revoked.isNotEmpty()) db.spaceDao().deleteByIds(revoked)
        db.spaceDao().upsertAll(spaces.map { it.toEntity() })
        for (space in spaces) {
            runCatching { syncSpaceLocked(space.id, editorLevelOf(space.myRole)) }
        }
    }

    suspend fun syncSpace(spaceId: String) = mutex.withLock {
        val role = db.spaceDao().byId(spaceId)?.myRole
        syncSpaceLocked(spaceId, editorLevelOf(role))
    }

    suspend fun wipe() = withContext(Dispatchers.IO) {
        // 先清补传队列（同互斥锁），防止登出后旧账号内容被传到新会话。
        runCatching { outbox.wipe() }
        db.clearAllTables()
        // clearAllTables 只删行不缩文件，VACUUM 后缓存大小才归零
        runCatching {
            db.openHelper.writableDatabase.execSQL("PRAGMA wal_checkpoint(TRUNCATE)")
            db.openHelper.writableDatabase.execSQL("VACUUM")
        }
    }

    private suspend fun syncSpaceLocked(spaceId: String, level: String) {
        if (db.syncStateDao().byId(spaceId) == null) {
            bootstrap(spaceId, level)
            return
        }
        try {
            changes(spaceId, level)
        } catch (e: ApiException) {
            if (!e.isAclChanged() && !e.isCursorExpired()) throw e
            clearSpaceCache(spaceId)
            bootstrap(spaceId, level)
        }
    }

    private suspend fun bootstrap(spaceId: String, level: String) {
        var cursor: String? = null
        while (true) {
            val resp = apiCall { api.syncBootstrap(SyncBootstrapRequest(spaceId, cursor, PAGE)) }
            applyItems(level, resp.items)
            cursor = resp.nextCursor
            if (!resp.hasMore || cursor == null) {
                if (resp.syncCursor.isNotBlank()) {
                    db.syncStateDao().upsert(
                        SyncStateEntity(spaceId, resp.syncCursor, resp.aclVersion, resp.snapshotSeq, now()),
                    )
                }
                return
            }
        }
    }

    private suspend fun changes(spaceId: String, level: String) {
        var cursor = db.syncStateDao().byId(spaceId)?.cursor ?: return
        while (true) {
            val resp = apiCall { api.syncChanges(spaceId, cursor, PAGE) }
            applyItems(level, resp.items)
            if (resp.syncCursor.isBlank()) return
            db.syncStateDao().upsert(
                SyncStateEntity(spaceId, resp.syncCursor, resp.aclVersion, "", now()),
            )
            if (!resp.hasMore) return
            cursor = resp.nextCursor ?: resp.syncCursor
        }
    }

    private suspend fun applyItems(level: String, items: List<SyncItemDto>) {
        if (items.isEmpty()) return
        val deletes = items
            .filter { it.op == "delete" }
            .mapNotNull { it.entityId.takeIf { id -> id.isNotBlank() } }
        val upserts = items
            .filter { it.op != "delete" && it.entityType == "page" }
            .mapNotNull { it.toPayload() }

        db.withTransaction {
            if (deletes.isNotEmpty()) {
                db.pageObjectDao().deleteByPageIds(deletes)
                db.pageContentDao().deleteByPageIds(deletes)
                db.pageDao().deleteByIds(deletes)
            }
            if (upserts.isNotEmpty()) {
                val existing = db.pageDao().byIds(upserts.map { it.id }).associateBy { it.id }
                db.pageDao().upsertAll(
                    upserts.map { it.toEntity(existing[it.id]?.myLevel, level) },
                )
                db.pageContentDao().upsertAll(upserts.mapNotNull { it.toContentEntity() })
            }
        }
    }

    private suspend fun clearSpaceCache(spaceId: String) {
        db.withTransaction {
            db.pageObjectDao().deleteBySpace(spaceId)
            db.pageContentDao().deleteBySpace(spaceId)
            db.pageDao().deleteBySpace(spaceId)
            db.syncStateDao().delete(spaceId)
        }
    }

    private fun ApiException.isAclChanged(): Boolean = httpStatus == 409 || code == "ACL_CHANGED"

    private fun ApiException.isCursorExpired(): Boolean = httpStatus == 410 || code == "CURSOR_EXPIRED"

    private fun now(): Long = System.currentTimeMillis()

    private companion object {
        const val PAGE = 100
    }
}
