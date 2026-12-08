package com.knowledgehub.core.auth

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.content.Context
import android.util.Base64
import com.knowledgehub.core.model.DeviceSession
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.inject.Inject
import javax.inject.Singleton

/** 令牌保险箱：Keystore 不可导出 AES 密钥加密后存私有 SharedPreferences。 */
@Singleton
class TokenVault @Inject constructor(@ApplicationContext context: Context) {
    private val prefs = context.getSharedPreferences("kh_secure", Context.MODE_PRIVATE)
    private val json = Json { ignoreUnknownKeys = true }

    @Serializable
    private data class Stored(
        val access: String,
        val refresh: String,
        val accessExpiresAt: Long,
        val refreshExpiresAt: String,
        val deviceId: String,
        val userId: String,
        val name: String,
        val email: String,
        val isAdmin: Boolean,
    )

    fun save(session: DeviceSession) {
        val stored = Stored(
            access = session.accessToken,
            refresh = session.refreshToken,
            accessExpiresAt = session.accessExpiresAt,
            refreshExpiresAt = session.refreshExpiresAt,
            deviceId = session.deviceId,
            userId = session.user.id,
            name = session.user.name,
            email = session.user.email,
            isAdmin = session.user.isSystemAdmin,
        )
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val payload = cipher.iv + cipher.doFinal(json.encodeToString(stored).toByteArray())
        prefs.edit().putString(KEY_BLOB, Base64.encodeToString(payload, Base64.NO_WRAP)).apply()
    }

    fun load(): DeviceSession? {
        val blob = prefs.getString(KEY_BLOB, null) ?: return null
        return runCatching {
            val payload = Base64.decode(blob, Base64.NO_WRAP)
            val iv = payload.copyOfRange(0, 12)
            val body = payload.copyOfRange(12, payload.size)
            val cipher = Cipher.getInstance(TRANSFORM)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
            val stored = json.decodeFromString<Stored>(String(cipher.doFinal(body)))
            DeviceSession(
                accessToken = stored.access,
                refreshToken = stored.refresh,
                accessExpiresAt = stored.accessExpiresAt,
                refreshExpiresAt = stored.refreshExpiresAt,
                deviceId = stored.deviceId,
                user = com.knowledgehub.core.model.AuthUser(
                    stored.userId, stored.email, stored.name, stored.isAdmin, "internal",
                ),
            )
        }.getOrNull()
    }

    fun clear() {
        prefs.edit().remove(KEY_BLOB).apply()
    }

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return generator.generateKey()
    }

    private companion object {
        const val KEY_ALIAS = "kh_token_key"
        const val KEY_BLOB = "session_blob"
        const val TRANSFORM = "AES/GCM/NoPadding"
    }
}
