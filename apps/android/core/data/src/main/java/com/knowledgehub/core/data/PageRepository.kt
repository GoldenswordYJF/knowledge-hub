package com.knowledgehub.core.data

import androidx.room.withTransaction
import com.knowledgehub.core.database.KhDatabase
import com.knowledgehub.core.database.PageContentEntity
import com.knowledgehub.core.model.PageDetail
import com.knowledgehub.core.model.PageSummary
import com.knowledgehub.core.model.Space
import com.knowledgehub.core.model.TrashItem
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.network.BulkIdsRequest
import com.knowledgehub.core.network.CreatePageRequest
import com.knowledgehub.core.network.CreatedPageDto
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.MarkdownBodyDto
import com.knowledgehub.core.network.PurgeResultDto
import com.knowledgehub.core.network.RestoreResultDto
import com.knowledgehub.core.network.SaveContentRequest
import com.knowledgehub.core.network.SaveContentResultDto
import com.knowledgehub.core.network.apiCall
import com.knowledgehub.core.network.toModel
import java.time.OffsetDateTime
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class PageRepository @Inject constructor(
    private val api: KhApi,
    private val db: KhDatabase,
    private val gate: VersionGate,
    private val recentStore: RecentPagesStore,
) {

    suspend fun spaces(): List<Space> = try {
        val items = apiCall { api.spaces().map { it.toModel() } }
        runCatching { db.spaceDao().upsertAll(items.map { it.toEntity() }) }
        items
    } catch (e: ApiException) {
        if (e.code != NETWORK) throw e
        db.spaceDao().all().map { it.toModel() }.ifEmpty { throw e }
    }

    /** 循环游标拉完整空间目录（服务端游标是排序快照，不并发合并）。 */
    suspend fun pages(spaceId: String): List<PageSummary> = try {
        val all = mutableListOf<PageSummary>()
        var cursor: String? = null
        do {
            val page = apiCall { api.pages(spaceId, cursor = cursor) }
            all += page.items.map { it.toModel() }
            cursor = page.nextCursor
        } while (page.hasMore && cursor != null)
        runCatching { cachePageList(spaceId, all) }
        all
    } catch (e: ApiException) {
        if (e.code != NETWORK) throw e
        db.pageDao().bySpace(spaceId).map { it.toSummary() }.ifEmpty { throw e }
    }

    suspend fun ensureInbox(): Space = apiCall { api.ensureInbox().toModel() }

    /** 随手贴时间线：服务端按 created_at 倒序，游标翻页；断网回退本地缓存。 */
    suspend fun inboxSlice(spaceId: String, cursor: String? = null, limit: Int = 30): PageSlice = try {
        val page = apiCall { api.pages(spaceId, limit = limit, cursor = cursor, sort = "created") }
        val items = page.items.map { it.toModel() }
        runCatching { cachePageList(spaceId, items) }
        PageSlice(items, page.nextCursor, page.hasMore)
    } catch (e: ApiException) {
        if (e.code != NETWORK) throw e
        val cached = db.pageDao().bySpace(spaceId).map { it.toSummary() }
        if (cached.isEmpty()) throw e
        PageSlice(cached.sortedByDescending { it.createdAt.orEmpty() }, null, false)
    }

    suspend fun page(id: String): PageDetail = try {
        val page = apiCall { api.page(id).toModel() }
        runCatching { cacheDetail(page) }
        page
    } catch (e: ApiException) {
        if (e.code != NETWORK) throw e
        cachedDetail(id) ?: throw e
    }

    suspend fun createNote(
        spaceId: String,
        parentId: String? = null,
        title: String,
        markdown: String = "",
    ): CreatedPageDto {
        gate.ensureWritable()
        return apiCall {
            api.createPage(CreatePageRequest(spaceId, parentId, title, "note", MarkdownBodyDto(markdown)))
        }
    }

    /** 补传成功后把新页写进本地缓存，避免刚上传完又断网时时间线短暂丢条目。 */
    suspend fun rememberCreated(dto: CreatedPageDto) {
        cachePageList(
            dto.spaceId,
            listOf(
                PageSummary(
                    id = dto.id,
                    spaceId = dto.spaceId,
                    parentId = dto.parentId,
                    type = dto.type,
                    title = dto.title,
                    status = null,
                    filename = null,
                    mime = null,
                    position = 0,
                    createdAt = OffsetDateTime.now().toString(),
                    updatedAt = null,
                ),
            ),
        )
    }

    suspend fun saveNote(
        pageId: String,
        revision: Int,
        title: String,
        markdown: String,
    ): SaveContentResultDto {
        gate.ensureWritable()
        val result = apiCall {
            api.saveContent(pageId, revision.toString(), SaveContentRequest(markdown, title))
        }
        runCatching { cacheSavedNote(pageId, title, markdown, result.revision) }
        return result
    }

    suspend fun deletePage(pageId: String) {
        gate.ensureWritable()
        apiCall { api.deletePage(pageId) }
        recentStore.remove(listOf(pageId))
        runCatching {
            db.withTransaction {
                val ids = listOf(pageId)
                db.pageObjectDao().deleteByPageIds(ids)
                db.pageContentDao().deleteByPageIds(ids)
                db.pageDao().deleteByIds(ids)
            }
        }
    }

    /** 批量软删除（进回收站）；分片满足服务端单次 500 条上限。 */
    suspend fun deletePages(spaceId: String, pageIds: List<String>) {
        if (pageIds.isEmpty()) return
        gate.ensureWritable()
        pageIds.chunked(200).forEach { chunk ->
            apiCall { api.bulkDeletePages(spaceId, BulkIdsRequest(chunk)) }
        }
        recentStore.remove(pageIds)
        runCatching {
            db.withTransaction {
                db.pageObjectDao().deleteByPageIds(pageIds)
                db.pageContentDao().deleteByPageIds(pageIds)
                db.pageDao().deleteByIds(pageIds)
            }
        }
    }

    /** 服务端页面是否已不可见（删除/失去权限）；网络等未知错误返回 null，避免误删。 */
    suspend fun pageGone(id: String): Boolean? = try {
        apiCall { api.page(id) }
        false
    } catch (e: ApiException) {
        when (e.httpStatus) {
            403, 404, 410 -> true
            else -> null
        }
    }

    /** 随手贴回收站：服务端只列每棵已删子树的根；不走本地缓存，离线时直接报错。 */
    suspend fun trash(spaceId: String): List<TrashItem> = apiCall { api.trash(spaceId).map { it.toModel() } }

    /** 回收站内容浏览：已删页正常接口按不存在处理，这里走只读专用端点。 */
    suspend fun trashedPage(id: String): PageDetail = apiCall { api.trashedPage(id).toModel() }

    suspend fun restorePages(ids: List<String>): RestoreResultDto {
        if (ids.isEmpty()) return RestoreResultDto()
        gate.ensureWritable()
        return apiCall { api.bulkRestorePages(BulkIdsRequest(ids)) }
    }

    suspend fun purgePages(ids: List<String>): PurgeResultDto {
        if (ids.isEmpty()) return PurgeResultDto()
        gate.ensureWritable()
        return apiCall { api.bulkPurgePages(BulkIdsRequest(ids)) }
    }

    private suspend fun cachePageList(spaceId: String, items: List<PageSummary>) {
        val existing = db.pageDao().bySpace(spaceId).associateBy { it.id }
        val defaultLevel = editorLevelOf(db.spaceDao().byId(spaceId)?.myRole)
        val rows = items.map { summary ->
            val old = existing[summary.id]
            summary.toEntity(old?.myLevel ?: defaultLevel, old?.slug).copy(
                revision = old?.revision ?: 0,
                createdAt = summary.createdAt ?: old?.createdAt,
            )
        }
        db.pageDao().upsertAll(rows)
    }

    private suspend fun cacheDetail(page: PageDetail) {
        val old = db.pageDao().byId(page.id)
        db.withTransaction {
            db.pageDao().upsertAll(
                listOf(
                    page.toEntity(old?.slug).copy(
                        createdAt = old?.createdAt,
                        position = old?.position ?: 0,
                    ),
                ),
            )
            db.pageContentDao().upsertAll(listOf(page.toContentEntity()))
            db.pageObjectDao().deleteByPageIds(listOf(page.id))
            page.toObjectEntities().takeIf { it.isNotEmpty() }?.let { db.pageObjectDao().upsertAll(it) }
        }
    }

    private suspend fun cachedDetail(id: String): PageDetail? {
        val row = db.pageDao().byId(id) ?: return null
        return row.toDetail(db.pageContentDao().byId(id), db.pageObjectDao().byPage(id))
    }

    private suspend fun cacheSavedNote(pageId: String, title: String, markdown: String, revision: Int) {
        val old = db.pageDao().byId(pageId) ?: return
        val content = db.pageContentDao().byId(pageId)
        db.withTransaction {
            db.pageDao().upsertAll(
                listOf(old.copy(title = title, revision = revision, updatedAt = OffsetDateTime.now().toString())),
            )
            db.pageContentDao().upsertAll(
                listOf(
                    (content ?: PageContentEntity(
                        pageId = pageId,
                        schema = "markdown-v1",
                        markdown = null,
                        html = null,
                        filename = null,
                        mime = null,
                        sourceUrl = null,
                        fetchedAt = null,
                        description = null,
                        size = null,
                        pageTextsJson = "[]",
                    )).copy(markdown = markdown),
                ),
            )
        }
    }

    private companion object {
        const val NETWORK = "NETWORK"
    }
}

data class PageSlice(
    val items: List<PageSummary>,
    val nextCursor: String?,
    val hasMore: Boolean,
)
