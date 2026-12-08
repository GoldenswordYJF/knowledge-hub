package com.knowledgehub.core.data

import com.knowledgehub.core.database.PageContentEntity
import com.knowledgehub.core.database.PageEntity
import com.knowledgehub.core.database.PageObjectEntity
import com.knowledgehub.core.database.SpaceEntity
import com.knowledgehub.core.model.PageDetail
import com.knowledgehub.core.model.PageObjectInfo
import com.knowledgehub.core.model.PageSummary
import com.knowledgehub.core.model.PageText
import com.knowledgehub.core.model.Space
import com.knowledgehub.core.network.FlexibleLongSerializer
import com.knowledgehub.core.network.KhJson
import com.knowledgehub.core.network.PageTextDto
import com.knowledgehub.core.network.SyncItemDto
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonObject

internal fun editorLevelOf(role: String?): String =
    if (role in setOf("owner", "editor", "admin")) "editor" else "viewer"

internal fun Space.toEntity(): SpaceEntity = SpaceEntity(id, name, slug, description, kind, myRole)

internal fun SpaceEntity.toModel(): Space = Space(id, name, slug, description, kind, myRole)

internal fun PageEntity.toSummary(): PageSummary = PageSummary(
    id, spaceId, parentId, type, title, status, filename, mime, position, createdAt, updatedAt,
)

internal fun PageSummary.toEntity(myLevel: String, slug: String? = null): PageEntity = PageEntity(
    id = id,
    spaceId = spaceId,
    parentId = parentId,
    type = type,
    title = title,
    status = status,
    slug = slug,
    filename = filename,
    mime = mime,
    position = position,
    revision = 0,
    myLevel = myLevel,
    createdAt = createdAt,
    updatedAt = updatedAt,
)

internal fun PageDetail.toEntity(slug: String? = null): PageEntity = PageEntity(
    id = id,
    spaceId = spaceId,
    parentId = parentId,
    type = type,
    title = title,
    status = status,
    slug = slug,
    filename = filename,
    mime = mime,
    position = 0,
    revision = revision,
    myLevel = myLevel,
    createdAt = null,
    updatedAt = updatedAt,
)

internal fun PageDetail.toContentEntity(pageIdOverride: String = id): PageContentEntity = PageContentEntity(
    pageId = pageIdOverride,
    schema = contentSchema,
    markdown = markdown,
    html = html,
    filename = filename,
    mime = mime,
    sourceUrl = sourceUrl,
    fetchedAt = fetchedAt,
    description = description,
    size = contentSize,
    pageTextsJson = KhJson.encodeToString(
        ListSerializer(PageTextDto.serializer()),
        pageTexts.map { PageTextDto(it.text, it.pageNo) },
    ),
)

internal fun PageDetail.toObjectEntities(): List<PageObjectEntity> =
    objects.map { PageObjectEntity(id, it.id, it.role, it.mime, it.size) }

internal fun PageContentEntity.decodeTexts(): List<PageText> = runCatching {
    KhJson.decodeFromString(ListSerializer(PageTextDto.serializer()), pageTextsJson)
        .map { PageText(it.pageNo, it.text) }
}.getOrDefault(emptyList())

internal fun PageEntity.toDetail(
    content: PageContentEntity?,
    objects: List<PageObjectEntity>,
): PageDetail = PageDetail(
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
    filename = content?.filename ?: filename,
    mime = content?.mime ?: mime,
    sourceUrl = content?.sourceUrl,
    fetchedAt = content?.fetchedAt,
    description = content?.description,
    contentSize = content?.size,
    pageTexts = content?.decodeTexts().orEmpty(),
    myLevel = myLevel,
    objects = objects.map { PageObjectInfo(it.role, it.objectId, it.mime, it.size) },
)

@Serializable
internal data class SyncPagePayload(
    val id: String = "",
    val spaceId: String = "",
    val parentId: String? = null,
    val type: String = "note",
    val title: String = "",
    val status: String? = null,
    val slug: String? = null,
    val position: Int = 0,
    val revision: Int = 1,
    val createdAt: String? = null,
    val updatedAt: String? = null,
    val content: SyncContentPayload? = null,
)

@Serializable
internal data class SyncContentPayload(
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

internal fun SyncItemDto.toPayload(): SyncPagePayload? {
    val raw = data ?: return null
    return runCatching {
        KhJson.decodeFromJsonElement(SyncPagePayload.serializer(), JsonObject(raw))
    }.getOrNull()?.takeIf { it.id.isNotBlank() }
}

internal fun SyncPagePayload.toEntity(existingLevel: String?, fallbackLevel: String): PageEntity = PageEntity(
    id = id,
    spaceId = spaceId,
    parentId = parentId,
    type = type,
    title = title,
    status = status,
    slug = slug,
    filename = content?.filename,
    mime = content?.mime,
    position = position,
    revision = revision,
    myLevel = existingLevel ?: fallbackLevel,
    createdAt = createdAt,
    updatedAt = updatedAt,
)

internal fun SyncPagePayload.toContentEntity(): PageContentEntity? {
    val c = content ?: return null
    return PageContentEntity(
        pageId = id,
        schema = c.schema,
        markdown = c.markdown,
        html = c.html,
        filename = c.filename,
        mime = c.mime,
        sourceUrl = c.url ?: c.finalUrl,
        fetchedAt = c.fetchedAt,
        description = c.description,
        size = c.size.takeIf { it > 0 },
        pageTextsJson = KhJson.encodeToString(ListSerializer(PageTextDto.serializer()), c.pages),
    )
}
