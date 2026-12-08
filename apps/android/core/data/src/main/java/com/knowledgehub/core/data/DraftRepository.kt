package com.knowledgehub.core.data

import com.knowledgehub.core.database.DraftEntity
import com.knowledgehub.core.database.KhDatabase
import javax.inject.Inject
import javax.inject.Singleton

data class LocalDraft(val title: String, val markdown: String, val baseRevision: Int)

/** 编辑器离线草稿：与同步缓存分表，撤权清缓存不会丢草稿。 */
@Singleton
class DraftRepository @Inject constructor(private val db: KhDatabase) {

    suspend fun save(pageId: String, title: String, markdown: String, baseRevision: Int) {
        db.draftDao().upsert(
            DraftEntity(pageId, title, markdown, baseRevision, System.currentTimeMillis()),
        )
    }

    suspend fun get(pageId: String): LocalDraft? = db.draftDao().byId(pageId)
        ?.let { LocalDraft(it.title, it.markdown, it.baseRevision) }

    suspend fun delete(pageId: String) = db.draftDao().delete(pageId)
}
