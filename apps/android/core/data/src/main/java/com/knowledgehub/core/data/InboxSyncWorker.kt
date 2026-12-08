package com.knowledgehub.core.data

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.knowledgehub.core.auth.InitResult
import com.knowledgehub.core.auth.SessionManager
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject

/** 随手贴补传：联网约束触发；传输类失败按指数退避重试，超过 8 次交给前台再试。 */
@HiltWorker
class InboxSyncWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted params: WorkerParameters,
    private val session: SessionManager,
    private val outbox: InboxOutboxRepository,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        if (session.accessToken == null && session.initialize() != InitResult.READY) {
            return Result.success()
        }
        val result = outbox.flush()
        return if ((result.pending > 0 || result.networkDown) && runAttemptCount < MAX_ATTEMPTS) {
            Result.retry()
        } else {
            Result.success()
        }
    }

    private companion object {
        const val MAX_ATTEMPTS = 8
    }
}
