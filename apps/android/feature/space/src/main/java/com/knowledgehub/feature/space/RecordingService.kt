package com.knowledgehub.feature.space

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.knowledgehub.core.data.AudioRecorder
import dagger.hilt.android.AndroidEntryPoint
import java.io.File
import java.time.LocalDateTime
import javax.inject.Inject
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/** 录音期间的前台服务：先进入前台再开麦，并提供通知里的停止入口。 */
@AndroidEntryPoint
class RecordingService : Service() {

    @Inject
    lateinit var recorder: AudioRecorder

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var sessionStarted = false
    private var observing = false
    private var foregroundStarted = false

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                if (!ensureForeground()) {
                    recorder.report("无法进入前台录音，请检查通知权限")
                    stopSelf()
                    return START_NOT_STICKY
                }
                val spaceId = intent.getStringExtra(EXTRA_SPACE_ID)
                if (spaceId.isNullOrBlank()) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                val dir = File(cacheDir, "inbox").apply { mkdirs() }
                val file = File(dir, InboxLogic.recordingName(LocalDateTime.now()))
                sessionStarted = true
                recorder.start(spaceId, file, "随手贴录音")
                observe()
            }
            ACTION_STOP -> recorder.stop()
            else -> stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        recorder.stop()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        if (recorder.state.value.recording) recorder.stop()
        scope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun observe() {
        if (observing) return
        observing = true
        scope.launch {
            recorder.state
                .map { it.recording to it.uploading }
                .distinctUntilChanged()
                .collect { (recording, uploading) ->
                    if (!recording && !uploading) {
                        if (sessionStarted) {
                            ServiceCompat.stopForeground(this@RecordingService, ServiceCompat.STOP_FOREGROUND_REMOVE)
                            stopSelf()
                        }
                    } else {
                        updateNotification()
                    }
                }
        }
    }

    private fun ensureForeground(): Boolean {
        if (foregroundStarted) return true
        return runCatching {
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                buildNotification(),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            )
            foregroundStarted = true
        }.isSuccess
    }

    private fun updateNotification() {
        if (!foregroundStarted) return
        runCatching {
            getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, buildNotification())
        }
    }

    private fun buildNotification(): Notification {
        val state = recorder.state.value
        val open = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            data = Uri.parse("kh://inbox")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val contentIntent = open?.let {
            PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, RecordingService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentIntent(contentIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
        if (state.recording) {
            builder
                .setContentTitle("随手贴录音中")
                .setContentText("点按返回随手贴")
                .setWhen(System.currentTimeMillis() - state.seconds * 1000L)
                .setUsesChronometer(true)
                .addAction(0, "停止", stopIntent)
        } else if (state.uploading) {
            builder
                .setContentTitle("正在保存录音…")
                .setContentText("上传完成后会出现在随手贴")
                .setProgress(0, 0, true)
                .setUsesChronometer(false)
        } else {
            builder
                .setContentTitle("随手贴录音准备中")
                .setContentText("点按返回随手贴")
        }
        return builder.build()
    }

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "随手贴录音", NotificationManager.IMPORTANCE_LOW).apply {
                setShowBadge(false)
                setSound(null, null)
            },
        )
    }

    companion object {
        private const val CHANNEL_ID = "inbox_recording"
        private const val NOTIFICATION_ID = 7101
        private const val ACTION_START = "com.knowledgehub.feature.space.RECORD_START"
        private const val ACTION_STOP = "com.knowledgehub.feature.space.RECORD_STOP"
        private const val EXTRA_SPACE_ID = "space_id"

        fun start(context: Context, spaceId: String) {
            val intent = Intent(context, RecordingService::class.java)
                .setAction(ACTION_START)
                .putExtra(EXTRA_SPACE_ID, spaceId)
            ContextCompat.startForegroundService(context, intent)
        }
    }
}
