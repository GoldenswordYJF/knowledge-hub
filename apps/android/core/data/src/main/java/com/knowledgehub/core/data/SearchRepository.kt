package com.knowledgehub.core.data

import com.knowledgehub.core.model.SearchHit
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.apiCall
import com.knowledgehub.core.network.toModel
import kotlinx.serialization.json.JsonPrimitive
import javax.inject.Inject
import javax.inject.Singleton

data class SearchPage(
    val items: List<SearchHit>,
    val nextCursor: String?,
    val hasMore: Boolean,
    val degraded: String?,
)

@Singleton
class SearchRepository @Inject constructor(private val api: KhApi) {

    suspend fun search(q: String, cursor: String? = null, limit: Int = 20): SearchPage =
        apiCall {
            val dto = api.search(q = q, limit = limit, cursor = cursor)
            SearchPage(
                items = dto.items.map { hit ->
                    val anchor = hit.anchor?.let { el ->
                        if (el is JsonPrimitive) el.content else el.toString()
                    }
                    hit.toModel(anchor)
                },
                nextCursor = dto.nextCursor,
                hasMore = dto.hasMore,
                degraded = dto.degraded,
            )
        }
}
