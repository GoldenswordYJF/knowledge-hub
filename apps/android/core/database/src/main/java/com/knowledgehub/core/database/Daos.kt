package com.knowledgehub.core.database

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Upsert
import kotlinx.coroutines.flow.Flow

@Dao
interface SpaceDao {
    @Query("SELECT * FROM spaces ORDER BY name")
    suspend fun all(): List<SpaceEntity>

    @Query("SELECT * FROM spaces WHERE id = :id")
    suspend fun byId(id: String): SpaceEntity?

    @Upsert
    suspend fun upsertAll(rows: List<SpaceEntity>)

    @Query("DELETE FROM spaces WHERE id IN (:ids)")
    suspend fun deleteByIds(ids: List<String>)
}

@Dao
interface PageDao {
    @Query("SELECT * FROM pages WHERE spaceId = :spaceId ORDER BY position, title")
    suspend fun bySpace(spaceId: String): List<PageEntity>

    @Query("SELECT * FROM pages WHERE id = :id")
    suspend fun byId(id: String): PageEntity?

    @Query("SELECT * FROM pages WHERE id IN (:ids)")
    suspend fun byIds(ids: List<String>): List<PageEntity>

    @Upsert
    suspend fun upsertAll(rows: List<PageEntity>)

    @Query("DELETE FROM pages WHERE id IN (:ids)")
    suspend fun deleteByIds(ids: List<String>)

    @Query("DELETE FROM pages WHERE spaceId = :spaceId")
    suspend fun deleteBySpace(spaceId: String)
}

@Dao
interface PageContentDao {
    @Query("SELECT * FROM page_contents WHERE pageId = :pageId")
    suspend fun byId(pageId: String): PageContentEntity?

    @Upsert
    suspend fun upsertAll(rows: List<PageContentEntity>)

    @Query("DELETE FROM page_contents WHERE pageId IN (:pageIds)")
    suspend fun deleteByPageIds(pageIds: List<String>)

    @Query("DELETE FROM page_contents WHERE pageId IN (SELECT id FROM pages WHERE spaceId = :spaceId)")
    suspend fun deleteBySpace(spaceId: String)
}

@Dao
interface PageObjectDao {
    @Query("SELECT * FROM page_objects WHERE pageId = :pageId")
    suspend fun byPage(pageId: String): List<PageObjectEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(rows: List<PageObjectEntity>)

    @Query("DELETE FROM page_objects WHERE pageId IN (:pageIds)")
    suspend fun deleteByPageIds(pageIds: List<String>)

    @Query("DELETE FROM page_objects WHERE pageId IN (SELECT id FROM pages WHERE spaceId = :spaceId)")
    suspend fun deleteBySpace(spaceId: String)
}

@Dao
interface SyncStateDao {
    @Query("SELECT * FROM sync_state WHERE spaceId = :spaceId")
    suspend fun byId(spaceId: String): SyncStateEntity?

    @Upsert
    suspend fun upsert(row: SyncStateEntity)

    @Query("DELETE FROM sync_state WHERE spaceId = :spaceId")
    suspend fun delete(spaceId: String)
}

@Dao
interface DraftDao {
    @Query("SELECT * FROM drafts WHERE pageId = :pageId")
    suspend fun byId(pageId: String): DraftEntity?

    @Upsert
    suspend fun upsert(row: DraftEntity)

    @Query("DELETE FROM drafts WHERE pageId = :pageId")
    suspend fun delete(pageId: String)

    @Query("SELECT COUNT(*) FROM drafts")
    suspend fun count(): Int
}

@Dao
interface NotificationDao {
    @Query("SELECT * FROM notifications")
    suspend fun all(): List<NotificationEntity>

    @Upsert
    suspend fun upsertAll(rows: List<NotificationEntity>)

    @Query("DELETE FROM notifications")
    suspend fun deleteAll()

    @Query("UPDATE notifications SET read = 1 WHERE id = :id")
    suspend fun markRead(id: String)
}

@Dao
interface InboxOutboxDao {
    /** 时间线展示用：最新在前，包含失败项。 */
    @Query("SELECT * FROM inbox_outbox WHERE userId = :userId ORDER BY createdAt DESC")
    fun flowByUser(userId: String): Flow<List<InboxOutboxEntity>>

    /** 补传用：旧条目优先，避免新条目插队。 */
    @Query("SELECT * FROM inbox_outbox WHERE userId = :userId ORDER BY createdAt ASC")
    suspend fun byUserAsc(userId: String): List<InboxOutboxEntity>

    @Query("SELECT * FROM inbox_outbox WHERE id = :id")
    suspend fun byId(id: String): InboxOutboxEntity?

    @Query("SELECT * FROM inbox_outbox")
    suspend fun all(): List<InboxOutboxEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(row: InboxOutboxEntity)

    @Query("UPDATE inbox_outbox SET state = :state, attempts = :attempts, lastError = :lastError WHERE id = :id")
    suspend fun updateState(id: String, state: String, attempts: Int, lastError: String?)

    @Query("DELETE FROM inbox_outbox WHERE id = :id")
    suspend fun delete(id: String)

    /** 进程中断留下的 SENDING 回到 PENDING；只有补传互斥锁持有者调用。 */
    @Query("UPDATE inbox_outbox SET state = 'PENDING' WHERE state = 'SENDING'")
    suspend fun resetSending()

    @Query("DELETE FROM inbox_outbox")
    suspend fun deleteAll()
}
