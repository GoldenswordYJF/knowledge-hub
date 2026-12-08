package com.knowledgehub.core.data

import android.content.Context
import com.knowledgehub.core.model.PageDetail
import dagger.hilt.android.qualifiers.ApplicationContext
import org.json.JSONArray
import org.json.JSONObject
import javax.inject.Inject
import javax.inject.Singleton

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
        val raw = prefs.getString(KEY, null) ?: return emptyList()
        runCatching {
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

    fun record(page: PageDetail) {
        if (page.title.isBlank()) return
        synchronized(this) {
            val updated = list()
                .filterNot { it.id == page.id }
                .toMutableList()
            updated.add(0, Recent(page.id, page.spaceId, page.title, page.type, System.currentTimeMillis()))
            val array = JSONArray()
            updated.take(MAX).forEach {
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
    }

    private companion object {
        const val KEY = "items"
        const val MAX = 30
    }
}
