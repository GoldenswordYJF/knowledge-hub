package com.knowledgehub.app

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.knowledgehub.core.auth.InitResult
import com.knowledgehub.core.auth.SessionManager
import com.knowledgehub.core.data.NotificationRepository
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject

/** 后台 15 min 站内通知轮询（push 未启用时的降级路径）。 */
@HiltWorker
class NotificationPollWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted params: WorkerParameters,
    private val session: SessionManager,
    private val notifications: NotificationRepository,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        if (session.accessToken == null && session.initialize() != InitResult.READY) {
            return Result.success()
        }
        runCatching { notifications.refresh() }
        return Result.success()
    }
}
