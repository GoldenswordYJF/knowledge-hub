package com.knowledgehub.core.network

import com.knowledgehub.core.model.AuthUser
import com.knowledgehub.core.model.Citation
import com.knowledgehub.core.model.ClipOutcome
import com.knowledgehub.core.model.ClientConfig
import com.knowledgehub.core.model.DeviceInfo
import com.knowledgehub.core.model.DeviceSession
import com.knowledgehub.core.model.JobInfo
import com.knowledgehub.core.model.NotificationInfo
import com.knowledgehub.core.model.PageDetail
import com.knowledgehub.core.model.PageObjectInfo
import com.knowledgehub.core.model.PageSummary
import com.knowledgehub.core.model.PageText
import com.knowledgehub.core.model.SearchHit
import com.knowledgehub.core.model.Space
import com.knowledgehub.core.model.SpacePage
import com.knowledgehub.core.model.TrashItem
import com.knowledgehub.core.model.UploadOutcome
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

@Serializable
data class DeviceLoginRequest(
    val email: String,
    val password: String,
    val deviceName: String? = null,
    val platform: String,
)

@Serializable
data class RefreshRequest(val refreshToken: String)

@Serializable
data class SessionDto(
    val accessToken: String,
    val refreshToken: String,
    val tokenType: String = "Bearer",
    val accessExpiresIn: Long = 900,
    val accessExpiresAt: String? = null,
    val refreshExpiresAt: String? = null,
    val deviceId: String,
    val user: UserDto,
)

@Serializable
data class UserDto(
    val id: String,
    val email: String,
    val name: String,
    val isSystemAdmin: Boolean = false,
    val kind: String = "internal",
)

@Serializable
data class ClientConfigDto(
    val apiVersion: String = "v1",
    val minAppVersion: String = "1.0.0",
    val upload: UploadLimitsDto = UploadLimitsDto(),
    val capabilities: CapabilitiesDto = CapabilitiesDto(),
    val deepLinkHost: String = "",
)

@Serializable
data class UploadLimitsDto(
    val maxBytes: Long = 104857600,
    val singleLimit: Long = 104857600,
    val partSize: Int = 8388608,
    val sessionHours: Int = 24,
)

@Serializable
data class CapabilitiesDto(
    val push: Boolean = false,
    val offlineCache: Boolean = true,
    val resumableUpload: Boolean = false,
    val rangeDownload: Boolean = true,
    val sseResume: Boolean = true,
    val ocr: Boolean = false,
    val asr: Boolean = false,
)

@Serializable
data class SpaceDto(
    val id: String,
    val name: String,
    val slug: String? = null,
    val description: String? = null,
    val kind: String? = null,
    val myRole: String = "viewer",
)

@Serializable
data class PageRowDto(
    val id: String,
    @SerialName("space_id") val spaceId: String,
    @SerialName("parent_id") val parentId: String? = null,
    val title: String = "",
    val type: String = "note",
    val status: String? = null,
    val filename: String? = null,
    val mime: String? = null,
    val position: Int = 0,
    val createdAt: String? = null,
    val updatedAt: String? = null,
)

@Serializable
data class PageListDto(
    val items: List<PageRowDto> = emptyList(),
    val nextCursor: String? = null,
    val hasMore: Boolean = false,
)

@Serializable
data class PageContentDto(
    val schema: String? = null,
    val markdown: String? = null,
    val html: String? = null,
    val filename: String? = null,
    val mime: String? = null,
    val url: String? = null,
    val finalUrl: String? = null,
    val status: String? = null,
    val fetchedAt: String? = null,
    val description: String? = null,
    @Serializable(with = FlexibleLongSerializer::class) val size: Long = 0,
    val pages: List<PageTextDto> = emptyList(),
)

@Serializable
data class PageTextDto(val text: String = "", val pageNo: Int = 0)

@Serializable
data class PageObjectDto(
    val role: String = "attachment",
    val id: String,
    val mime: String = "",
    @Serializable(with = FlexibleLongSerializer::class) val size: Long = 0,
)

@Serializable
data class PageDto(
    val id: String,
    val spaceId: String,
    val parentId: String? = null,
    val type: String = "note",
    val title: String = "",
    val status: String? = null,
    val revision: Int = 1,
    val updatedAt: String? = null,
    val content: PageContentDto? = null,
    val myLevel: String = "viewer",
    val objects: List<PageObjectDto> = emptyList(),
)

@Serializable
data class MarkdownBodyDto(val markdown: String)

@Serializable
data class CreatePageRequest(
    val spaceId: String,
    val parentId: String? = null,
    val title: String,
    val type: String? = null,
    val content: MarkdownBodyDto? = null,
)

@Serializable
data class CreatedPageDto(
    val id: String,
    val spaceId: String,
    val parentId: String? = null,
    val type: String = "note",
    val title: String = "",
    val slug: String? = null,
    val revision: Int = 1,
)

@Serializable
data class BulkIdsRequest(val ids: List<String>)

@Serializable
data class BulkDeleteResultDto(val affected: Int = 0, val roots: Int = 0)

@Serializable
data class TrashRowDto(
    val id: String,
    val title: String = "",
    val type: String = "note",
    val filename: String? = null,
    val mime: String? = null,
    val deletedAt: String? = null,
    val subtreeDocs: Int = 1,
    @Serializable(with = FlexibleLongSerializer::class) val bytes: Long = 0,
    val purgeAt: String? = null,
)

@Serializable
data class RestoreResultDto(val restored: Int = 0, val skipped: List<String> = emptyList())

@Serializable
data class PurgeResultDto(
    val retentionDays: Int = 0,
    val cutoff: String? = null,
    val candidates: Int = 0,
    val deletedPages: Int = 0,
    val citationsMarked: Int = 0,
    val objectsRemoved: Int = 0,
    val skipped: Int = 0,
)

@Serializable
data class SaveContentRequest(val markdown: String, val title: String? = null)

@Serializable
data class SaveContentResultDto(
    val id: String,
    val revision: Int,
    val indexVersion: Int? = null,
    val updatedAt: String? = null,
)

@Serializable
data class PatchPageRequest(
    val title: String? = null,
    val status: String? = null,
)

@Serializable
data class PatchResultDto(
    val id: String,
    val title: String? = null,
    val status: String? = null,
    val revision: Int = 1,
)

@Serializable
data class MovableRequest(val parentId: String? = null, val position: Int = 0)

@Serializable
data class SearchHitDto(
    val pageId: String,
    val spaceId: String,
    val title: String = "",
    val type: String = "note",
    val snippet: String = "",
    val anchor: JsonElement? = null,
    val score: Double? = null,
)

@Serializable
data class SearchResultDto(
    val items: List<SearchHitDto> = emptyList(),
    val nextCursor: String? = null,
    val hasMore: Boolean = false,
    val degraded: String? = null,
)

@Serializable
data class JobPageDto(val title: String? = null, val spaceId: String? = null, val indexVersion: Int? = null)

@Serializable
data class JobDto(
    val id: String,
    val pageId: String? = null,
    val kind: String? = null,
    val status: String = "queued",
    val parser: String? = null,
    val errorCode: String? = null,
    val errorMessage: String? = null,
    val createdAt: String? = null,
    val finishedAt: String? = null,
    val page: JobPageDto? = null,
)

@Serializable
data class JobListDto(
    val items: List<JobDto> = emptyList(),
    val nextCursor: String? = null,
    val hasMore: Boolean = false,
)

@Serializable
data class NotificationDto(
    val id: String,
    val type: String = "",
    val payload: JsonElement? = null,
    val readAt: String? = null,
    val createdAt: String? = null,
)

@Serializable
data class NotificationListDto(
    val items: List<NotificationDto> = emptyList(),
    val unread: Int = 0,
    val nextCursor: String? = null,
    val hasMore: Boolean = false,
)

@Serializable
data class DeviceDto(
    val id: String,
    val deviceName: String? = null,
    val platform: String? = null,
    val lastSeenAt: String? = null,
    val createdAt: String? = null,
    val current: Boolean = false,
)

@Serializable
data class ClipRequest(val url: String, val spaceId: String, val parentId: String? = null)

@Serializable
data class ClipItemDto(val url: String = "", val pageId: String? = null, val jobId: String? = null, val reused: Boolean = false)

@Serializable
data class ClipRejectDto(val url: String = "", val code: String = "", val message: String = "")

@Serializable
data class ClipResponseDto(
    val items: List<ClipItemDto> = emptyList(),
    val rejected: List<ClipRejectDto> = emptyList(),
)

@Serializable
data class UploadResultDto(val pageId: String? = null, val objectId: String? = null, val jobId: String? = null)

fun UserDto.toModel() = AuthUser(id, email, name, isSystemAdmin, kind)

fun SessionDto.toModel(now: Long = System.currentTimeMillis()): DeviceSession {
    val expiresAt = accessExpiresAt?.let { runCatching { java.time.Instant.parse(it).toEpochMilli() }.getOrNull() }
        ?: (now + accessExpiresIn * 1000)
    return DeviceSession(accessToken, refreshToken, expiresAt, refreshExpiresAt ?: "", deviceId, user.toModel())
}

fun SpaceDto.toModel() = Space(id, name, slug, description, kind, myRole)

fun PageRowDto.toModel() = PageSummary(
    id, spaceId, parentId, type, title, status, filename, mime, position, createdAt, updatedAt,
)

fun TrashRowDto.toModel() = TrashItem(
    id = id,
    title = title,
    type = type,
    filename = filename,
    mime = mime,
    deletedAt = deletedAt,
    subtreeDocs = subtreeDocs,
    bytes = bytes,
    purgeAt = purgeAt,
)

fun PageDto.toModel() = PageDetail(
    id = id,
    spaceId = spaceId,
    parentId = parentId,
    type = type,
    title = title,
    status = status,
    revision = revision,
    updatedAt = updatedAt,
    contentSchema = content?.schema,
    markdown = content?.markdown,
    html = content?.html,
    filename = content?.filename,
    mime = content?.mime,
    sourceUrl = content?.url ?: content?.finalUrl,
    fetchedAt = content?.fetchedAt,
    description = content?.description,
    contentSize = content?.size?.takeIf { it > 0 },
    pageTexts = content?.pages.orEmpty().map { PageText(it.pageNo, it.text) },
    myLevel = myLevel,
    objects = objects.map { PageObjectInfo(it.role, it.id, it.mime, it.size) },
)

fun SearchHitDto.toModel(anchorText: String?) =
    SearchHit(pageId, spaceId, title, type, snippet, anchorText, score)

fun JobDto.toModel() = JobInfo(
    id = id,
    pageId = pageId,
    kind = kind,
    status = status,
    parser = parser,
    errorCode = errorCode,
    errorMessage = errorMessage,
    createdAt = createdAt,
    finishedAt = finishedAt,
    pageTitle = page?.title,
    pageSpaceId = page?.spaceId,
)

fun NotificationDto.toModel(title: String?, message: String?, pageId: String?) =
    NotificationInfo(id, type, title, message, pageId, readAt != null, createdAt)

fun DeviceDto.toModel() = DeviceInfo(id, deviceName, platform, lastSeenAt, createdAt, current)

fun ClientConfigDto.toModel() = ClientConfig(
    apiVersion = apiVersion,
    minAppVersion = minAppVersion,
    maxUploadBytes = upload.maxBytes,
    singleUploadLimit = upload.singleLimit,
    partSize = upload.partSize,
    resumableUpload = capabilities.resumableUpload,
    rangeDownload = capabilities.rangeDownload,
    sseResume = capabilities.sseResume,
    push = capabilities.push,
    deepLinkHost = deepLinkHost.ifBlank { null },
)

fun ClipResponseDto.toOutcome(url: String): ClipOutcome {
    clipOf(url)?.let { return ClipOutcome(it.pageId, it.jobId, null, null) }
    rejected.firstOrNull()?.let { return ClipOutcome(null, null, it.code, it.message) }
    return ClipOutcome(null, null, "CLIP_FAILED", "服务端未返回任务信息")
}

private fun ClipResponseDto.clipOf(url: String): ClipItemDto? =
    items.firstOrNull { it.url == url } ?: items.firstOrNull()

fun UploadResultDto.toModel() = UploadOutcome(pageId, objectId, jobId)

@Suppress("unused")
fun Citation.toDto() = Citation(chunkId, pageId, title, anchor, snippet)

fun <T> List<T>.pageOf(next: String?): SpacePage<T> = SpacePage(this, next, next != null)
