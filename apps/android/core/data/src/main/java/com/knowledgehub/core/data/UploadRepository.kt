package com.knowledgehub.core.data

import android.content.ContentResolver
import android.content.Context
import android.database.Cursor
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.provider.OpenableColumns
import com.knowledgehub.core.datastore.AppPreferences
import com.knowledgehub.core.model.UploadOutcome
import com.knowledgehub.core.network.ApiException
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.apiCall
import com.knowledgehub.core.network.toModel
import dagger.hilt.android.qualifiers.ApplicationContext
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.RequestBody
import okio.BufferedSink
import java.io.FileNotFoundException
import java.io.IOException
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton

data class LocalUpload(
    val id: String = UUID.randomUUID().toString(),
    val uri: Uri,
    val name: String,
    val size: Long,
    val mime: String?,
)

@Singleton
class UploadRepository @Inject constructor(
    @ApplicationContext private val context: Context,
    private val api: KhApi,
    private val prefs: AppPreferences,
    private val gate: VersionGate,
) {
    private val resolver: ContentResolver = context.contentResolver

    fun describe(uri: Uri): LocalUpload {
        val name = resolver.displayName(uri) ?: uri.lastPathSegment?.substringAfterLast('/') ?: "文件"
        val size = resolver.sizeOf(uri)
        val mime = resolver.getType(uri)
        return LocalUpload(uri = uri, name = name, size = size, mime = mime)
    }

    /**
     * M1 中转上传（fs 存储 resumableUpload=false 时的回退路）：
     * 单次 multipart + Idempotency-Key；失败重试复用同一键，服务端不会重复建页。
     */
    suspend fun upload(
        spaceId: String,
        upload: LocalUpload,
        parentId: String? = null,
        description: String? = null,
        onProgress: (sent: Long, total: Long) -> Unit = { _, _ -> },
    ): UploadOutcome {
        gate.ensureWritable()
        if (prefs.wifiOnlyUpload() && !onWifi()) {
            throw ApiException("WIFI_REQUIRED", "已开启仅 Wi-Fi 上传，当前使用移动网络")
        }
        return apiCall {
            val media = upload.mime?.toMediaType()
            val fileBody = UriRequestBody(resolver, upload.uri, media, upload.size, onProgress)
            val filePart = MultipartBody.Part.createFormData("file", upload.name, fileBody)
            val plain = "text/plain".toMediaType()
            api.upload(
                file = filePart,
                spaceId = RequestBody.create(plain, spaceId),
                parentId = parentId?.let { RequestBody.create(plain, it) },
                description = description?.let { RequestBody.create(plain, it) },
                idempotencyKey = upload.id,
            ).toModel()
        }
    }

    private fun onWifi(): Boolean {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return true
        val caps = manager.getNetworkCapabilities(manager.activeNetwork) ?: return false
        return caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
    }
}

private class UriRequestBody(
    private val resolver: ContentResolver,
    private val uri: Uri,
    private val media: MediaType?,
    private val length: Long,
    private val onProgress: (Long, Long) -> Unit,
) : RequestBody() {
    override fun contentType(): MediaType? = media

    override fun contentLength(): Long = length

    override fun writeTo(sink: BufferedSink) {
        val input = resolver.openInputStream(uri) ?: throw FileNotFoundException(uri.toString())
        input.use { stream ->
            val buffer = ByteArray(64 * 1024)
            var sent = 0L
            while (true) {
                val read = stream.read(buffer)
                if (read < 0) break
                if (read > 0) {
                    sink.write(buffer, 0, read)
                    sent += read
                    onProgress(sent, length)
                }
            }
            if (length >= 0 && sent != length) {
                throw IOException("文件长度变化：预期 $length，实际 $sent")
            }
        }
    }
}

private fun ContentResolver.displayName(uri: Uri): String? =
    query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c: Cursor ->
        if (c.moveToFirst()) c.getString(0) else null
    }

private fun ContentResolver.sizeOf(uri: Uri): Long =
    query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c: Cursor ->
        if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else -1L
    } ?: -1L
