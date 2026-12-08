package com.knowledgehub.core.data

import com.knowledgehub.core.model.JobInfo
import com.knowledgehub.core.model.SpacePage
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.apiCall
import com.knowledgehub.core.network.pageOf
import com.knowledgehub.core.network.toModel
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class JobsRepository @Inject constructor(private val api: KhApi) {

    suspend fun jobs(status: String? = null, cursor: String? = null, limit: Int = 30): SpacePage<JobInfo> =
        apiCall {
            val page = api.jobs(limit = limit, cursor = cursor, status = status)
            page.items.map { it.toModel() }.pageOf(page.nextCursor)
        }

    suspend fun job(id: String): JobInfo = apiCall { api.job(id).toModel() }

    suspend fun retry(id: String): String = apiCall { api.retryJob(id).jobId }
}
