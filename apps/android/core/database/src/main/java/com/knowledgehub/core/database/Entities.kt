package com.knowledgehub.core.database

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(tableName = "spaces")
data class SpaceEntity(
    @PrimaryKey val id: String,
    val name: String,
    val slug: String?,
    val description: String?,
    val kind: String?,
    val myRole: String,
)

@Entity(tableName = "pages", indices = [Index("spaceId")])
data class PageEntity(
    @PrimaryKey val id: String,
    val spaceId: String,
    val parentId: String?,
    val type: String,
    val title: String,
    val status: String?,
    val slug: String?,
    val filename: String?,
    val mime: String?,
    val position: Int,
    val revision: Int,
    val myLevel: String,
    val createdAt: String?,
    val updatedAt: String?,
)

@Entity(tableName = "page_contents")
data class PageContentEntity(
    @PrimaryKey val pageId: String,
    val schema: String?,
    val markdown: String?,
    val html: String?,
    val filename: String?,
    val mime: String?,
    val sourceUrl: String?,
    val fetchedAt: String?,
    val description: String?,
    val size: Long?,
    val pageTextsJson: String,
)

@Entity(tableName = "page_objects", primaryKeys = ["pageId", "objectId"])
data class PageObjectEntity(
    val pageId: String,
    val objectId: String,
    val role: String,
    val mime: String,
    val size: Long,
)

@Entity(tableName = "sync_state")
data class SyncStateEntity(
    @PrimaryKey val spaceId: String,
    val cursor: String,
    val aclVersion: String,
    val snapshotSeq: String,
    val syncedAt: Long,
)

@Entity(tableName = "drafts")
data class DraftEntity(
    @PrimaryKey val pageId: String,
    val title: String,
    val markdown: String,
    val baseRevision: Int,
    val updatedAt: Long,
)

@Entity(tableName = "notifications")
data class NotificationEntity(
    @PrimaryKey val id: String,
    val type: String,
    val title: String?,
    val message: String?,
    val pageId: String?,
    val read: Boolean,
    val createdAt: String?,
)

/** 随手贴离线暂存：先落本地再补传，文件本体在 filesDir/inbox-outbox。 */
@Entity(tableName = "inbox_outbox", indices = [Index("userId"), Index("state")])
data class InboxOutboxEntity(
    @PrimaryKey val id: String,
    val userId: String,
    val spaceId: String?,
    /** TEXT / URL / FILE */
    val kind: String,
    val text: String?,
    val filePath: String?,
    val name: String?,
    val mime: String?,
    val size: Long?,
    val description: String?,
    /** epoch millis，展示时转 ISO。 */
    val createdAt: Long,
    /** PENDING / SENDING / FAILED */
    val state: String,
    val attempts: Int,
    val lastError: String?,
)
