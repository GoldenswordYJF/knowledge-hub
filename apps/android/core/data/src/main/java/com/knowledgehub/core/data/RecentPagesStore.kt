package com.knowledgehub.core.data

import android.content.Context
import com.knowledgehub.core.model.PageDetail
import dagger.hilt.android.qualifiers.ApplicationContext
import org.json.JSONArray
import org.json.JSONObject
import javax.inject.Inject
import javax.inject.Singleton

internal const val RECENT_MAX = 20
internal const val RECENT_WEEK_MS = 7L * 24 * 60 * 60 * 1000

/** 主页最近阅读只展示最近一周、最多 20 条；按访问时间倒序存储。 */
internal fun visibleRecent(items: List<RecentPagesStore.Recent>, nowMs: Long): List<RecentPagesStore.Recent> =
    items.filter { it.visitedAt >= nowMs - RECENT_WEEK_MS }.take(RECENT_MAX)

/** 已删除的页面不再出现在最近阅读。 */
internal fun withoutIds(items: List<RecentPagesStore.Recent>, ids: Set<String>): List<RecentPagesStore.Recent> =
    items.filterNot { it.id in ids }

/** 本地最近阅读（先于 C5 的 Room 落地，仅保留轻量快照）。 */
@Singleton
class RecentPagesStore @Inject constructor(@ApplicationContext context: Context) {
    private val prefs = context.getSharedPreferences("kh_recent", Context.MODE_PRIVATE)

    data class Recent(
        val id: String,
        val spaceId: String,
        val title: String,
        val type: String,
        val visitedAt: Long,
    )

    fun list(): List<Recent> = synchronized(this) {
        visibleRecent(readAll(), System.currentTimeMillis())
    }

    /** 页面删除（进回收站）时同步移除，避免空间主页继续列出。 */
    fun remove(ids: Collection<String>) {
        if (ids.isEmpty()) return
        synchronized(this) {
            save(withoutIds(readAll(), ids.toSet()))
        }
    }

    fun record(page: PageDetail) {
        if (page.title.isBlank()) return
        synchronized(this) {
            val updated = readAll()
                .filterNot { it.id == page.id }
                .toMutableList()
            updated.add(0, Recent(page.id, page.spaceId, page.title, page.type, System.currentTimeMillis()))
            save(updated.take(RECENT_MAX))
        }
    }

    private fun readAll(): List<Recent> {
        val raw = prefs.getString(KEY, null) ?: return emptyList()
        return runCatching {
            val array = JSONArray(raw)
            buildList {
                for (i in 0 until array.length()) {
                    val o = array.getJSONObject(i)
                    add(
                        Recent(
                            id = o.getString("id"),
                            spaceId = o.optString("spaceId"),
                            title = o.optString("title"),
                            type = o.optString("type"),
                            visitedAt = o.optLong("visitedAt"),
                        )
                    )
                }
            }
        }.getOrDefault(emptyList())
    }

    private fun save(items: List<Recent>) {
        val array = JSONArray()
        items.forEach {
            array.put(
                JSONObject()
                    .put("id", it.id)
                    .put("spaceId", it.spaceId)
                    .put("title", it.title)
                    .put("type", it.type)
                    .put("visitedAt", it.visitedAt)
            )
        }
        prefs.edit().putString(KEY, array.toString()).apply()
    }

    private companion object {
        const val KEY = "items"
    }
}
