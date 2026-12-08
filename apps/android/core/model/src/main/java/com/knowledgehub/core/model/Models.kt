package com.knowledgehub.core.model

data class AuthUser(
    val id: String,
    val email: String,
    val name: String,
    val isSystemAdmin: Boolean,
    val kind: String,
)

data class DeviceSession(
    val accessToken: String,
    val refreshToken: String,
    val accessExpiresAt: Long,
    val refreshExpiresAt: String,
    val deviceId: String,
    val user: AuthUser,
)

data class Space(
    val id: String,
    val name: String,
    val slug: String?,
    val description: String?,
    val kind: String?,
    val myRole: String,
)

data class PageSummary(
    val id: String,
    val spaceId: String,
    val parentId: String?,
    val type: String,
    val title: String,
    val status: String?,
    val filename: String?,
    val mime: String?,
    val position: Int,
    val createdAt: String?,
    val updatedAt: String?,
    /** 随手贴本地暂存行（尚未上传服务器）。 */
    val pending: Boolean = false,
)

data class PageObjectInfo(val role: String, val id: String, val mime: String, val size: Long)

data class TrashItem(
    val id: String,
    val title: String,
    val type: String,
    val filename: String?,
    val mime: String?,
    val deletedAt: String?,
    val subtreeDocs: Int,
    val bytes: Long,
    val purgeAt: String?,
)

data class PageText(val pageNo: Int, val text: String)

data class PageDetail(
    val id: String,
    val spaceId: String,
    val parentId: String?,
    val type: String,
    val title: String,
    val status: String?,
    val revision: Int,
    val updatedAt: String?,
    val contentSchema: String?,
    val markdown: String?,
    val html: String?,
    val filename: String?,
    val mime: String?,
    val sourceUrl: String?,
    val fetchedAt: String?,
    val description: String?,
    val contentSize: Long?,
    val pageTexts: List<PageText>,
    val myLevel: String,
    val objects: List<PageObjectInfo>,
)

data class SearchHit(
    val pageId: String,
    val spaceId: String,
    val title: String,
    val type: String,
    val snippet: String,
    val anchor: String?,
    val score: Double?,
)

data class Citation(
    val chunkId: String,
    val pageId: String,
    val title: String,
    val anchor: String?,
    val snippet: String,
)

data class DeviceInfo(
    val id: String,
    val deviceName: String?,
    val platform: String?,
    val lastSeenAt: String?,
    val createdAt: String?,
    val current: Boolean,
)

data class JobInfo(
    val id: String,
    val pageId: String?,
    val kind: String?,
    val status: String,
    val parser: String?,
    val errorCode: String?,
    val errorMessage: String?,
    val createdAt: String?,
    val finishedAt: String?,
    val pageTitle: String?,
    val pageSpaceId: String?,
)

data class NotificationInfo(
    val id: String,
    val type: String,
    val title: String?,
    val message: String?,
    val pageId: String?,
    val read: Boolean,
    val createdAt: String?,
)

data class UploadOutcome(val pageId: String?, val objectId: String?, val jobId: String?)

data class ClipOutcome(
    val pageId: String?,
    val jobId: String?,
    val errorCode: String?,
    val errorMessage: String?,
)

data class ClientConfig(
    val apiVersion: String,
    val minAppVersion: String,
    val maxUploadBytes: Long,
    val singleUploadLimit: Long,
    val partSize: Int,
    val resumableUpload: Boolean,
    val rangeDownload: Boolean,
    val sseResume: Boolean,
    val push: Boolean,
    val deepLinkHost: String?,
)

data class SpacePage<T>(val items: List<T>, val nextCursor: String?, val hasMore: Boolean)
