package com.knowledgehub.core.data

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.knowledgehub.core.database.InboxOutboxEntity
import com.knowledgehub.core.database.InboxOutboxDao
import com.knowledgehub.core.database.KhDatabase
import com.knowledgehub.core.datastore.AppPreferences
import com.knowledgehub.core.network.ApiException
import dagger.hilt.android.qualifiers.ApplicationContext
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

data class OutboxFlushResult(
    val uploaded: Int = 0,
    val failed: Int = 0,
    val pending: Int = 0,
    val networkDown: Boolean = false,
    val notes: List<String> = emptyList(),
)

/** 供 UI 展示的队列快照（不暴露 Room 实体）。 */
data class OutboxItem(
    val id: String,
    val spaceId: String?,
    val kind: String,
    val text: String?,
    val name: String?,
    val mime: String?,
    val size: Long?,
    val createdAt: Long,
    val state: String,
    val lastError: String?,
    val attempts: Int,
)

/**
 * 随手贴写入优先队列：所有采集先落 Room（文件搬入 filesDir/inbox-outbox），
 * 再尝试上传；断网/传输失败保持 PENDING，由前台、进入页或 WorkManager 补传。
 * 登录账号、服务器、令牌都在发送前复查，登出与补传共用同一互斥锁。
 */
@Singleton
class InboxOutboxRepository @Inject constructor(
    @ApplicationContext private val context: Context,
    private val db: KhDatabase,
    private val pages: PageRepository,
    private val clips: ClipRepository,
    private val uploads: UploadRepository,
    private val prefs: AppPreferences,
) {
    private val dao: InboxOutboxDao = db.inboxOutboxDao()
    private val mutex = Mutex()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val dir = File(context.filesDir, DIR_NAME)

    init {
        scope.launch { runCatching { sweepOrphans() } }
    }

    fun pendingFlow(): Flow<List<OutboxItem>> = flow {
        val userId = prefs.user?.id
        if (userId == null) {
            emit(emptyList())
        } else {
            emitAll(dao.flowByUser(userId).map { rows -> rows.map { it.toItem() } })
        }
    }

    suspend fun enqueueText(spaceId: String?, title: String, markdown: String): String =
        insert(OutboxLogic.KIND_TEXT, spaceId, title = title, text = markdown)

    suspend fun enqueueUrl(spaceId: String?, url: String): String =
        insert(OutboxLogic.KIND_URL, spaceId, title = OutboxLogic.linkNoteTitle(url), text = url)

    /**
     * 把内容立即复制进应用私有目录（content:// 授权不可跨进程/重启），
     * 源文件（相机/录音/分享缓存）复制成功后删除。
     */
    suspend fun enqueueFile(
        spaceId: String?,
        uri: Uri,
        name: String,
        mime: String?,
        size: Long,
        description: String?,
    ): String = withContext(Dispatchers.IO) {
        val owner = prefs.user?.id ?: throw IllegalStateException("尚未登录")
        val id = UUID.randomUUID().toString()
        dir.mkdirs()
        val target = File(dir, "${id}_${OutboxLogic.sanitizeFileName(name)}")
        if (size > 0 && dir.usableSpace < size + MIN_FREE_BYTES) {
            throw IllegalStateException("本地存储空间不足，无法暂存该文件")
        }
        val part = File(dir, "${id}.part")
        try {
            val input = context.contentResolver.openInputStream(uri)
                ?: throw IOException("无法读取所选文件")
            input.use { stream ->
                part.outputStream().use { out ->
                    stream.copyTo(out)
                    out.flush()
                    (out as java.io.FileOutputStream).fd.sync()
                }
            }
            val copied = part.length()
            if (copied <= 0L || (size > 0 && copied != size)) {
                throw IOException("文件读取不完整，请重试")
            }
            if (!part.renameTo(target)) {
                part.copyTo(target, overwrite = true)
                part.delete()
            }
            dao.insert(
                InboxOutboxEntity(
                    id = id,
                    userId = owner,
                    spaceId = spaceId ?: prefs.inboxSpaceId(),
                    kind = OutboxLogic.KIND_FILE,
                    text = null,
                    filePath = target.absolutePath,
                    name = name,
                    mime = mime,
                    size = copied,
                    description = description,
                    createdAt = System.currentTimeMillis(),
                    state = OutboxLogic.STATE_PENDING,
                    attempts = 0,
                    lastError = null,
                ),
            )
        } catch (e: Exception) {
            part.delete()
            target.delete()
            throw e
        }
        if (uri.scheme == "file") {
            runCatching { uri.path?.let { File(it).delete() } }
        }
        id
    }

    suspend fun exists(id: String): Boolean = dao.byId(id) != null

    suspend fun retry(id: String) {
        val row = dao.byId(id) ?: return
        dao.updateState(id, OutboxLogic.STATE_PENDING, row.attempts, null)
        requestFlush()
    }

    suspend fun retryAllFailed() {
        dao.all()
            .filter { it.state == OutboxLogic.STATE_FAILED && it.userId == prefs.user?.id }
            .forEach { dao.updateState(it.id, OutboxLogic.STATE_PENDING, it.attempts, null) }
        requestFlush()
    }

    suspend fun deleteItem(id: String) {
        val row = dao.byId(id) ?: return
        row.filePath?.let { runCatching { File(it).delete() } }
        dao.delete(id)
    }

    fun requestFlush() {
        if (prefs.user == null) return
        scope.launch {
            runCatching { scheduleSync() }
            if (!hasValidatedNetwork()) return@launch
            runCatching { flush() }
        }
    }

    /** 调拨补传；与 wipe() 共用 mutex，登出不会把旧账号队列传进新会话。 */
    suspend fun flush(
        onProgress: ((index: Int, total: Int, fraction: Float) -> Unit)? = null,
    ): OutboxFlushResult = mutex.withLock {
        val user = prefs.user ?: return@withLock OutboxFlushResult()
        val server = prefs.serverBase
        dao.resetSending()
        val rows = dao.byUserAsc(user.id)
        if (rows.isEmpty()) return@withLock OutboxFlushResult()
        if (!hasValidatedNetwork()) {
            return@withLock OutboxFlushResult(pending = rows.size, networkDown = true)
        }
        var uploaded = 0
        var failed = 0
        var index = 0
        var abort = false
        val notes = mutableListOf<String>()
        for (row in rows) {
            if (abort) break
            // 登出、切服、切账号后立即停手，防止把 A 的内容传给 B。
            if (prefs.user?.id != user.id || prefs.serverBase != server) {
                abort = true
                break
            }
            val file = row.filePath?.let(::File)
            if (row.kind == OutboxLogic.KIND_FILE &&
                (file == null || !file.isFile || file.length() <= 0L ||
                    ((row.size ?: 0L) > 0L && file.length() != row.size))
            ) {
                dao.updateState(row.id, OutboxLogic.STATE_FAILED, row.attempts, "本地文件已丢失")
                failed++
                continue
            }
            dao.updateState(row.id, OutboxLogic.STATE_SENDING, row.attempts + 1, null)
            val attempt = row.attempts + 1
            try {
                val spaceId = row.spaceId ?: prefs.inboxSpaceId() ?: pages.ensureInbox().id.also {
                    runCatching { prefs.inboxSpaceId(it) }
                }
                when (row.kind) {
                    OutboxLogic.KIND_TEXT -> {
                        val dto = pages.createNote(
                            spaceId,
                            title = row.name ?: OutboxLogic.noteTitle(row.text.orEmpty(), defaultTitle(row.createdAt)),
                            markdown = row.text.orEmpty(),
                        )
                        runCatching { pages.rememberCreated(dto) }
                    }
                    OutboxLogic.KIND_URL -> if (submitUrl(spaceId, row.text.orEmpty())) {
                        notes += row.name ?: OutboxLogic.linkNoteTitle(row.text.orEmpty())
                    }
                    else -> uploads.upload(
                        spaceId = spaceId,
                        upload = LocalUpload(
                            id = row.id,
                            uri = Uri.fromFile(file),
                            name = row.name ?: file!!.name,
                            size = file!!.length(),
                            mime = row.mime,
                        ),
                        description = row.description,
                        onProgress = { sent, total ->
                            val fraction = if (total > 0) (sent.toFloat() / total).coerceIn(0f, 1f) else 0f
                            onProgress?.invoke(index, rows.size, fraction)
                        },
                    )
                }
                dao.delete(row.id)
                file?.delete()
                uploaded++
            } catch (e: CancellationException) {
                dao.updateState(row.id, OutboxLogic.STATE_PENDING, attempt, "已取消")
                throw e
            } catch (e: ApiException) {
                if (OutboxLogic.isAuthLost(e.httpStatus) || OutboxLogic.isGateBlocked(e.code)) {
                    dao.updateState(row.id, OutboxLogic.STATE_PENDING, attempt, e.message)
                    abort = true
                } else if (OutboxLogic.isRetryable(e.code, e.httpStatus)) {
                    dao.updateState(row.id, OutboxLogic.STATE_PENDING, attempt, e.message)
                    // 断网才是整队停手；服务器单条超时/限流只影响当前条目。
                    if (!hasValidatedNetwork()) abort = true
                } else {
                    dao.updateState(row.id, OutboxLogic.STATE_FAILED, attempt, e.message)
                    failed++
                }
            } catch (e: IOException) {
                dao.updateState(row.id, OutboxLogic.STATE_PENDING, attempt, e.message ?: "网络异常")
                if (!hasValidatedNetwork()) abort = true
            } catch (e: Exception) {
                dao.updateState(row.id, OutboxLogic.STATE_FAILED, attempt, e.message ?: "上传失败")
                failed++
            }
            index++
            onProgress?.invoke(index, rows.size, 0f)
        }
        val remaining = dao.byUserAsc(user.id)
        OutboxFlushResult(
            uploaded = uploaded,
            failed = failed,
            pending = remaining.count { it.state != OutboxLogic.STATE_FAILED },
            networkDown = abort && !hasValidatedNetwork(),
            notes = notes.toList(),
        )
    }

    /** 登出/切换服务器：清空队列与文件；与 flush 串行。 */
    suspend fun wipe() = mutex.withLock {
        dao.deleteAll()
        withContext(Dispatchers.IO) {
            dir.listFiles()?.forEach { runCatching { it.delete() } }
        }
    }

    private suspend fun submitUrl(spaceId: String, url: String): Boolean {
        val outcome = try {
            clips.submit(url, spaceId)
        } catch (e: ApiException) {
            if (e.httpStatus == 400) {
                saveLinkNote(spaceId, url)
                return true
            }
            throw e
        }
        if (outcome.errorCode != null || outcome.errorMessage != null) {
            // 与在线口径一致：白名单外或剪藏不受理时退化为链接笔记。
            saveLinkNote(spaceId, url)
            return true
        }
        return false
    }

    private suspend fun saveLinkNote(spaceId: String, url: String) {
        pages.createNote(
            spaceId,
            title = OutboxLogic.linkNoteTitle(url),
            markdown = OutboxLogic.linkNoteMarkdown(url),
        )
    }

    private suspend fun insert(
        kind: String,
        spaceId: String?,
        title: String,
        text: String?,
    ): String = withContext(Dispatchers.IO) {
        val owner = prefs.user?.id ?: throw IllegalStateException("尚未登录")
        val id = UUID.randomUUID().toString()
        dao.insert(
            InboxOutboxEntity(
                id = id,
                userId = owner,
                spaceId = spaceId ?: prefs.inboxSpaceId(),
                kind = kind,
                text = text,
                filePath = null,
                name = title,
                mime = null,
                size = null,
                description = null,
                createdAt = System.currentTimeMillis(),
                state = OutboxLogic.STATE_PENDING,
                attempts = 0,
                lastError = null,
            ),
        )
        scheduleSync()
        id
    }

    private fun hasValidatedNetwork(): Boolean {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return true
        val caps = manager.getNetworkCapabilities(manager.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }

    private suspend fun scheduleSync() {
        runCatching {
            val network = if (prefs.wifiOnlyUpload()) NetworkType.UNMETERED else NetworkType.CONNECTED
            val request = OneTimeWorkRequestBuilder<InboxSyncWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(network).build())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context)
                .enqueueUniqueWork(WORK_NAME, ExistingWorkPolicy.KEEP, request)
        }
    }

    /** 启动清理：无主文件、临时分片、丢失本体的队列条目。 */
    private suspend fun sweepOrphans() {
        val cutoff = System.currentTimeMillis() - ORPHAN_TTL_MS
        val rows = dao.all()
        val rowFiles = rows.mapNotNullTo(HashSet()) { it.filePath }
        dir.listFiles()?.forEach { f ->
            val stale = f.lastModified() < cutoff
            if (!stale) return@forEach
            if (f.name.endsWith(".part")) {
                f.delete()
            } else if (f.absolutePath !in rowFiles) {
                f.delete()
            }
        }
        rows.filter { it.kind == OutboxLogic.KIND_FILE }.forEach { row ->
            val file = row.filePath?.let(::File)
            if (file == null || !file.isFile) {
                dao.updateState(row.id, OutboxLogic.STATE_FAILED, row.attempts, "本地文件已丢失")
            }
        }
    }

    private fun defaultTitle(epochMs: Long): String {
        val fmt = java.time.format.DateTimeFormatter.ofPattern("M月d日 HH:mm")
        return "随手贴 " + java.time.LocalDateTime.ofInstant(
            java.time.Instant.ofEpochMilli(epochMs),
            java.time.ZoneId.systemDefault(),
        ).format(fmt)
    }

    private companion object {
        const val DIR_NAME = "inbox-outbox"
        const val WORK_NAME = "kh-inbox-outbox"
        const val ORPHAN_TTL_MS = 60 * 60 * 1000L
        const val MIN_FREE_BYTES = 8L * 1024 * 1024
    }
}

private fun InboxOutboxEntity.toItem(): OutboxItem = OutboxItem(
    id = id,
    spaceId = spaceId,
    kind = kind,
    text = text,
    name = name,
    mime = mime,
    size = size,
    createdAt = createdAt,
    state = state,
    lastError = lastError,
    attempts = attempts,
)
