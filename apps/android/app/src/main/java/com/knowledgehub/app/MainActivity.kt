package com.knowledgehub.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.view.WindowManager
import android.webkit.MimeTypeMap
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.runtime.getValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import com.knowledgehub.core.data.ConfigRepository
import com.knowledgehub.core.datastore.AppPreferences
import com.knowledgehub.core.designsystem.KhTheme
import dagger.hilt.android.AndroidEntryPoint
import java.io.File
import javax.inject.Inject
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@AndroidEntryPoint
class MainActivity : ComponentActivity() {

    @Inject
    lateinit var prefs: AppPreferences

    @Inject
    lateinit var config: ConfigRepository

    private val vm: AppViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // 配置变更重建时原始 SEND intent 还在，只认首次创建，避免重复入随手贴。
        handleIntent(intent, allowShare = savedInstanceState == null)
        lifecycleScope.launch {
            prefs.screenshotProtectFlow().collect { protect ->
                if (protect) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
                }
            }
        }
        setContent {
            val dark by prefs.darkModeFlow().collectAsStateWithLifecycle(initialValue = false)
            KhTheme(darkTheme = dark) {
                AppRoot(vm)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent, allowShare = true)
    }

    override fun onStart() {
        super.onStart()
        vm.onForeground()
    }

    override fun onStop() {
        vm.onBackground()
        super.onStop()
    }

    private fun handleIntent(intent: Intent?, allowShare: Boolean) {
        if (allowShare) handleShare(intent)
        vm.onDeepLink(intent?.data?.toString())
    }

    /**
     * 外部分享：先把 content URI 复制进 cache（读授权只在当前任务有效），再交给随手贴。
     * 处理完立刻清掉 action，避免旋转重建时二次入队。
     */
    private fun handleShare(intent: Intent?) {
        val action = intent?.action ?: return
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return
        val text = runCatching { intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString() }.getOrNull()
        // 第三方应用可能塞入非 Uri 的 EXTRA_STREAM，类型不符时按无附件处理。
        val streams: List<Uri> = runCatching {
            if (action == Intent.ACTION_SEND_MULTIPLE) {
                if (Build.VERSION.SDK_INT >= 33) {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
                }
            } else {
                listOfNotNull(streamOf(intent))
            }
        }.getOrDefault(emptyList())
        if (text.isNullOrBlank() && streams.isEmpty()) return
        intent.action = null
        if (streams.isEmpty()) {
            vm.onShare(text, emptyList())
            return
        }
        lifecycleScope.launch {
            // 先按当前上传上限挡掉超大文件，避免整段复制进缓存后才被服务端 413。
            val limit = withContext(Dispatchers.IO) {
                runCatching { config.refresh()?.singleUploadLimit }.getOrNull() ?: DEFAULT_SINGLE_LIMIT
            }
            var oversized = false
            val copied = withContext(Dispatchers.IO) {
                streams.mapIndexedNotNull { index, uri ->
                    if (sizeOf(uri) > limit) {
                        oversized = true
                        null
                    } else {
                        copyShared(uri, index)
                    }
                }
            }
            if (copied.isEmpty() && text.isNullOrBlank()) {
                val reason = if (oversized) {
                    "文件超过上传上限（${limit / (1024 * 1024)} MB）"
                } else {
                    "无法读取分享的文件"
                }
                vm.notify(reason)
            } else {
                vm.onShare(text, copied)
            }
        }
    }

    private fun sizeOf(uri: Uri): Long = runCatching {
        contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)
            ?.use { c -> if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else -1L }
            ?: -1L
    }.getOrDefault(-1L)

    private fun streamOf(intent: Intent): Uri? = if (Build.VERSION.SDK_INT >= 33) {
        intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
    } else {
        @Suppress("DEPRECATION")
        intent.getParcelableExtra(Intent.EXTRA_STREAM)
    }

    private fun copyShared(uri: Uri, index: Int): Uri? = runCatching {
        val dir = File(cacheDir, "inbox").apply { mkdirs() }
        val original = contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
        val mime = contentResolver.getType(uri)
        val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
            ?: original?.substringAfterLast('.', "")?.takeIf { it.length in 1..8 }
            ?: "bin"
        val base = (original ?: "share").replace(Regex("[\\\\/:*?\"<>|\\s]+"), "_").take(80)
        val name = if (Regex("\\.[A-Za-z0-9]{1,8}$").containsMatchIn(base)) base else "$base.$ext"
        val target = File(dir, "share-${System.currentTimeMillis()}-$index-$name")
        contentResolver.openInputStream(uri)?.use { input ->
            target.outputStream().use { input.copyTo(it) }
        } ?: return null
        if (target.length() == 0L) {
            target.delete()
            null
        } else {
            Uri.fromFile(target)
        }
    }.getOrNull()

    private companion object {
        const val DEFAULT_SINGLE_LIMIT = 100L * 1024 * 1024
    }
}
