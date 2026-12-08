package com.knowledgehub.app

import android.content.Context
import android.net.Uri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import com.knowledgehub.core.auth.InitResult
import com.knowledgehub.core.auth.SessionEvent
import com.knowledgehub.core.auth.SessionManager
import com.knowledgehub.core.data.InboxOutboxRepository
import com.knowledgehub.core.data.InboxShareBus
import com.knowledgehub.core.data.NotificationRepository
import com.knowledgehub.core.data.SyncRepository
import com.knowledgehub.core.data.VersionGate
import com.knowledgehub.core.data.VersionGateState
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

sealed interface StartState {
    data object Loading : StartState
    data object Login : StartState
    data object Main : StartState
}

@HiltViewModel
class AppViewModel @Inject constructor(
    val session: SessionManager,
    private val sync: SyncRepository,
    private val notifications: NotificationRepository,
    private val gate: VersionGate,
    @ApplicationContext private val context: Context,
    private val updater: UpdateManager,
    private val shareBus: InboxShareBus,
    private val outbox: InboxOutboxRepository,
) : ViewModel() {
    private val _start = MutableStateFlow<StartState>(StartState.Loading)
    val start: StateFlow<StartState> = _start.asStateFlow()

    val events: SharedFlow<SessionEvent> = session.events
    val unread: StateFlow<Int> = notifications.unread
    val gateState: StateFlow<VersionGateState> = gate.state
    val update: StateFlow<UpdateUiState?> = updater.state

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 4)
    val messages: SharedFlow<String> = _messages.asSharedFlow()

    private val _deepLinkSignal = MutableSharedFlow<Unit>(extraBufferCapacity = 4)
    val deepLinkSignal: SharedFlow<Unit> = _deepLinkSignal.asSharedFlow()

    private val _inboxSignal = MutableSharedFlow<Unit>(extraBufferCapacity = 4)
    val inboxSignal: SharedFlow<Unit> = _inboxSignal.asSharedFlow()

    private var pendingLink: String? = null
    private var pendingInbox = false
    private var pollJob: Job? = null
    private var dismissedCode: Long? = null
    private var lastCheckAt = 0L

    init {
        gate.bind(BuildConfig.VERSION_NAME)
        viewModelScope.launch {
            updater.messages.collect { _messages.emit(it) }
        }
        viewModelScope.launch {
            _start.value = when (session.initialize()) {
                InitResult.READY -> StartState.Main
                InitResult.NEED_LOGIN, InitResult.NEED_SERVER -> StartState.Login
            }
            if (_start.value == StartState.Main) {
                startSession()
                onForeground()
            }
        }
    }

    fun markLoggedIn() {
        _start.value = StartState.Main
        viewModelScope.launch {
            startSession()
            onForeground()
        }
    }

    fun markLoggedOut() {
        stopSession()
        _start.value = StartState.Login
    }

    fun logout() {
        stopSession()
        viewModelScope.launch {
            session.logout()
            _start.value = StartState.Login
        }
    }

    /** 设置页已调用 SessionManager.changeServer，这里只清本地态并回登录页。 */
    fun serverChanged() {
        stopSession()
        _start.value = StartState.Login
    }

    fun onForeground() {
        if (_start.value != StartState.Main) return
        checkForUpdate()
        outbox.requestFlush()
        pollJob?.cancel()
        pollJob = viewModelScope.launch {
            while (isActive) {
                runCatching { notifications.refresh() }
                gate.refresh()
                delay(FOREGROUND_POLL_MS)
            }
        }
    }

    /** 检查服务器上的安卓发布清单；自动检查按 30 分钟节流，手动检查总会播报结果。 */
    fun checkForUpdate(manual: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!manual && now - lastCheckAt < UPDATE_CHECK_TTL_MS) return
        lastCheckAt = now
        viewModelScope.launch {
            val found = runCatching { updater.check(BuildConfig.VERSION_CODE.toLong()) }.getOrNull()
            when {
                found != null && (manual || found.versionCode != dismissedCode) -> updater.offer(found)
                found == null && manual -> _messages.tryEmit("已是最新版本 ${BuildConfig.VERSION_NAME}")
            }
        }
    }

    fun dismissUpdate() {
        dismissedCode = updater.state.value?.update?.versionCode
        updater.dismiss()
    }

    fun startUpdate() = updater.start()

    fun onBackground() {
        pollJob?.cancel()
        pollJob = null
    }

    fun onDeepLink(uri: String?) {
        if (uri.isNullOrBlank()) return
        pendingLink = uri
        _deepLinkSignal.tryEmit(Unit)
    }

    fun takePendingLink(): String? {
        val link = pendingLink
        pendingLink = null
        return link
    }

    /** 外部分享（已复制到 cache 的 URI 或纯文本）→ 随手贴；登录未完成时等进入 Main 再跳。 */
    fun onShare(text: String?, uris: List<Uri>) {
        if (text.isNullOrBlank() && uris.isEmpty()) return
        shareBus.offer(text, uris)
        pendingInbox = true
        _inboxSignal.tryEmit(Unit)
    }

    fun takePendingInbox(): Boolean {
        if (!pendingInbox) return false
        pendingInbox = false
        return true
    }

    fun notify(message: String) {
        _messages.tryEmit(message)
    }

    private suspend fun startSession() {
        gate.refresh()
        notifications.warm()
        checkForUpdate()
        scheduleBackgroundPoll()
        outbox.requestFlush()
    }

    private fun stopSession() {
        pollJob?.cancel()
        pollJob = null
        cancelBackgroundPoll()
        runCatching { WorkManager.getInstance(context).cancelUniqueWork(OUTBOX_WORK_NAME) }
        viewModelScope.launch {
            runCatching { sync.wipe() }
            notifications.clear()
        }
    }

    private fun scheduleBackgroundPoll() {
        val request = PeriodicWorkRequestBuilder<NotificationPollWorker>(15, TimeUnit.MINUTES)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
        runCatching {
            WorkManager.getInstance(context)
                .enqueueUniquePeriodicWork(WORK_NAME, ExistingPeriodicWorkPolicy.KEEP, request)
        }
    }

    private fun cancelBackgroundPoll() {
        runCatching { WorkManager.getInstance(context).cancelUniqueWork(WORK_NAME) }
    }

    private companion object {
        const val FOREGROUND_POLL_MS = 60_000L
        const val WORK_NAME = "kh-notification-poll"
        const val OUTBOX_WORK_NAME = "kh-inbox-outbox"
        const val UPDATE_CHECK_TTL_MS = 30L * 60 * 1000
    }
}
