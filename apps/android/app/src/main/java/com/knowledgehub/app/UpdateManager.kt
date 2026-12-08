package com.knowledgehub.app

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import com.knowledgehub.core.data.AppUpdate
import com.knowledgehub.core.data.originOfServer
import com.knowledgehub.core.data.parseUpdateManifest
import com.knowledgehub.core.datastore.AppPreferences
import dagger.hilt.android.qualifiers.ApplicationContext
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** 更新弹窗的数据；downloading/percent 只在下发下载阶段有意义。 */
data class UpdateUiState(
    val update: AppUpdate,
    val downloading: Boolean = false,
    val percent: Int = 0,
    val error: String? = null,
)

/**
 * 自动升级：从当前服务器的 `/releases/android/latest.json` 取版本清单，比本机 versionCode 新才提示；
 * 下载进应用私有外部目录、校验 sha256 后交给系统安装器（未知来源由系统弹窗把关）。
 */
@Singleton
class UpdateManager @Inject constructor(
    @ApplicationContext private val context: Context,
    private val prefs: AppPreferences,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val _state = MutableStateFlow<UpdateUiState?>(null)
    val state: StateFlow<UpdateUiState?> = _state.asStateFlow()

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 4)
    val messages: SharedFlow<String> = _messages.asSharedFlow()

    private var job: Job? = null

    suspend fun check(currentVersionCode: Long): AppUpdate? = withContext(Dispatchers.IO) {
        val origin = prefs.serverBase?.let(::originOfServer) ?: return@withContext null
        val text = runCatching {
            val conn = (URL("$origin/releases/android/latest.json").openConnection() as HttpURLConnection).apply {
                connectTimeout = 5_000
                readTimeout = 5_000
            }
            if (conn.responseCode != 200) return@withContext null
            conn.inputStream.bufferedReader(Charsets.UTF_8).use { r ->
                val buf = CharArray(64 * 1024)
                val n = r.read(buf)
                if (n <= 0) "" else String(buf, 0, n)
            }
        }.getOrNull() ?: return@withContext null
        parseUpdateManifest(text, origin, currentVersionCode)
    }

    fun offer(update: AppUpdate) {
        if (job?.isActive != true) _state.value = UpdateUiState(update)
    }

    fun dismiss() {
        if (job?.isActive != true) _state.value = null
    }

    fun start() {
        val current = _state.value ?: return
        if (job?.isActive == true) return
        val update = current.update
        job = scope.launch {
            _state.value = UpdateUiState(update, downloading = true)
            val dir = (context.getExternalFilesDir("updates") ?: File(context.filesDir, "updates")).apply { mkdirs() }
            dir.listFiles()?.forEach { if (it.isFile && it.name != "kh-${update.versionCode}.apk.part") it.delete() }
            val target = File(dir, "kh-${update.versionCode}.apk")
            val part = File(dir, "${target.name}.part")
            try {
                download(update, part)
                if (update.sha256.isNotBlank() && sha256(part) != update.sha256) {
                    part.delete()
                    throw IllegalStateException("安装包校验失败，已丢弃")
                }
                if (target.exists()) target.delete()
                if (!part.renameTo(target)) throw IllegalStateException("安装包写入失败")
                install(target)
                _state.value = null
                _messages.tryEmit("已打开安装器，请按系统提示完成安装")
            } catch (e: ActivityNotFoundException) {
                part.delete()
                _state.value = UpdateUiState(update, error = "找不到系统安装器")
            } catch (e: Throwable) {
                part.delete()
                _state.value = UpdateUiState(update, error = e.message ?: "下载失败，请稍后重试")
            }
        }
    }

    private fun download(update: AppUpdate, part: File) {
        val conn = (URL(update.url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 10_000
            readTimeout = 60_000
        }
        if (conn.responseCode !in 200..299) throw IllegalStateException("下载失败（HTTP ${conn.responseCode}）")
        val total = conn.contentLengthLong.takeIf { it > 0 } ?: update.size
        var read = 0L
        var lastPercent = -1
        var lastAt = 0L
        conn.inputStream.use { input ->
            part.outputStream().use { out ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                    read += n
                    if (total > 0) {
                        val percent = ((read * 100) / total).toInt().coerceIn(0, 100)
                        val now = System.currentTimeMillis()
                        if (percent != lastPercent && (percent == 100 || now - lastAt >= 300)) {
                            lastPercent = percent
                            lastAt = now
                            _state.value = _state.value?.copy(downloading = true, percent = percent)
                        }
                    }
                }
            }
        }
    }

    private fun install(file: File) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}
