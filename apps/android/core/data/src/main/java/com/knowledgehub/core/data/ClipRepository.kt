package com.knowledgehub.core.data

import com.knowledgehub.core.model.ClipOutcome
import com.knowledgehub.core.network.ClipRequest
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.apiCall
import com.knowledgehub.core.network.toOutcome
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class ClipRepository @Inject constructor(
    private val api: KhApi,
    private val gate: VersionGate,
) {

    suspend fun submit(url: String, spaceId: String, parentId: String? = null): ClipOutcome {
        gate.ensureWritable()
        return apiCall {
            val target = url.trim()
            api.clip(ClipRequest(target, spaceId, parentId)).toOutcome(target)
        }
    }
}
