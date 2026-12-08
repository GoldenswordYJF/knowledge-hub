package com.knowledgehub.feature.reader

import android.net.Uri
import io.noties.markwon.image.ImageItem
import io.noties.markwon.image.SchemeHandler
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException

/** Markwon 图片加载走带 Authorization 的 OkHttp，服务端对象预览需要 Bearer。 */
class OkHttpSchemeHandler(private val client: OkHttpClient) : SchemeHandler() {

    override fun handle(raw: String, uri: Uri): ImageItem {
        val response = client.newCall(Request.Builder().url(raw).build()).execute()
        if (!response.isSuccessful) {
            response.close()
            throw IOException("image HTTP ${response.code}")
        }
        val body = response.body ?: throw IOException("image body empty")
        return ImageItem.withDecodingNeeded(body.contentType()?.toString(), body.byteStream())
    }

    override fun supportedSchemes(): Collection<String> = listOf("http", "https")
}
