package com.knowledgehub.core.datastore

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import java.net.URI
import javax.inject.Inject
import javax.inject.Singleton

private val Context.khDataStore: DataStore<Preferences> by preferencesDataStore(name = "kh_prefs")

/** 服务器地址与用户偏好；令牌不进这里（见 core:auth 的 Keystore 保险箱）。 */
@Singleton
class AppPreferences @Inject constructor(@ApplicationContext private val context: Context) {
    private val store = context.khDataStore

    @Volatile
    var serverBase: String? = null
        private set

    @Volatile
    var user: StoredUser? = null
        private set

    data class StoredUser(val id: String, val name: String, val email: String, val isAdmin: Boolean)

    suspend fun load() {
        val prefs = store.data.first()
        serverBase = prefs[KEY_SERVER]
        val id = prefs[KEY_USER_ID]
        user = if (id != null) {
            StoredUser(
                id = id,
                name = prefs[KEY_USER_NAME].orEmpty(),
                email = prefs[KEY_USER_EMAIL].orEmpty(),
                isAdmin = prefs[KEY_USER_ADMIN] == "1",
            )
        } else null
    }

    suspend fun saveUser(user: StoredUser) {
        this.user = user
        store.edit {
            it[KEY_USER_ID] = user.id
            it[KEY_USER_NAME] = user.name
            it[KEY_USER_EMAIL] = user.email
            it[KEY_USER_ADMIN] = if (user.isAdmin) "1" else "0"
        }
    }

    suspend fun clearUser() {
        user = null
        store.edit {
            it.remove(KEY_USER_ID)
            it.remove(KEY_USER_NAME)
            it.remove(KEY_USER_EMAIL)
            it.remove(KEY_USER_ADMIN)
            it.remove(KEY_INBOX_SPACE)
        }
    }

    /** 随手贴空间 id；断网时用它直接读本地缓存。 */
    suspend fun inboxSpaceId(value: String? = NO_CHANGE): String? {
        if (value != NO_CHANGE) {
            store.edit { if (value == null) it.remove(KEY_INBOX_SPACE) else it[KEY_INBOX_SPACE] = value }
        }
        return store.data.first()[KEY_INBOX_SPACE]
    }

    /** 登录过程中先设内存值（Interceptor 用），成功后再落盘。 */
    fun setTransientServer(raw: String) {
        normalizeServer(raw)?.let { serverBase = it }
    }

    /** 仅登录成功后调用；失败不落盘，避免记住打不通的地址。 */
    suspend fun rememberServer(raw: String) {
        val normalized = normalizeServer(raw) ?: return
        serverBase = normalized
        store.edit { it[KEY_SERVER] = normalized }
    }

    suspend fun forgetServer() {
        serverBase = null
        store.edit { it.remove(KEY_SERVER) }
    }

    suspend fun darkMode(flow: Boolean? = null): Boolean {
        if (flow != null) store.edit { it[KEY_DARK] = flow }
        return store.data.first()[KEY_DARK] ?: false
    }

    suspend fun screenshotProtect(flow: Boolean? = null): Boolean {
        if (flow != null) store.edit { it[KEY_SCREENSHOT] = flow }
        return store.data.first()[KEY_SCREENSHOT] ?: false
    }

    suspend fun wifiOnlyUpload(flow: Boolean? = null): Boolean {
        if (flow != null) store.edit { it[KEY_WIFI_ONLY] = flow }
        return store.data.first()[KEY_WIFI_ONLY] ?: false
    }

    fun darkModeFlow() = store.data.map { it[KEY_DARK] ?: false }

    fun screenshotProtectFlow() = store.data.map { it[KEY_SCREENSHOT] ?: false }

    fun wifiOnlyUploadFlow() = store.data.map { it[KEY_WIFI_ONLY] ?: false }

    suspend fun pendingDeepLink(value: String? = NO_CHANGE): String? {
        if (value != NO_CHANGE) store.edit { prefs ->
            if (value == null) prefs.remove(KEY_DEEP_LINK) else prefs[KEY_DEEP_LINK] = value
        }
        return store.data.first()[KEY_DEEP_LINK]
    }

    data class SearchHistoryEntry(val query: String, val at: Long)

    fun searchHistoryFlow(): Flow<List<SearchHistoryEntry>> = store.data.map { prefs ->
        val days = prefs[KEY_HISTORY_DAYS] ?: HISTORY_DAYS_DEFAULT
        if (days == HISTORY_OFF) emptyList()
        else decodeHistory(prefs[KEY_SEARCH_HISTORY]).filter { kept(it.at, days, System.currentTimeMillis()) }
    }

    fun historyRetentionDaysFlow(): Flow<Int> = store.data.map { it[KEY_HISTORY_DAYS] ?: HISTORY_DAYS_DEFAULT }

    suspend fun setHistoryRetentionDays(days: Int) {
        store.edit { prefs ->
            prefs[KEY_HISTORY_DAYS] = days
            if (days == HISTORY_OFF) prefs.remove(KEY_SEARCH_HISTORY)
        }
    }

    suspend fun recordSearch(query: String, now: Long = System.currentTimeMillis()) {
        val q = query.trim().replace(Regex("[\\t\\r\\n]+"), " ")
        if (q.isEmpty()) return
        store.edit { prefs ->
            val days = prefs[KEY_HISTORY_DAYS] ?: HISTORY_DAYS_DEFAULT
            if (days == HISTORY_OFF) return@edit
            val keptEntries = decodeHistory(prefs[KEY_SEARCH_HISTORY])
                .filter { it.query != q && kept(it.at, days, now) }
            prefs[KEY_SEARCH_HISTORY] = encodeHistory(
                (listOf(SearchHistoryEntry(q, now)) + keptEntries).take(HISTORY_MAX),
            )
        }
    }

    suspend fun removeSearchHistory(query: String) {
        store.edit { prefs ->
            prefs[KEY_SEARCH_HISTORY] = encodeHistory(decodeHistory(prefs[KEY_SEARCH_HISTORY]).filter { it.query != query })
        }
    }

    suspend fun clearSearchHistory() {
        store.edit { it.remove(KEY_SEARCH_HISTORY) }
    }

    private fun kept(at: Long, days: Int, now: Long): Boolean =
        days == HISTORY_FOREVER || at >= now - days.toLong() * 86_400_000L

    private fun decodeHistory(raw: String?): List<SearchHistoryEntry> =
        raw?.lineSequence()?.mapNotNull { line ->
            val tab = line.indexOf('\t')
            if (tab <= 0) return@mapNotNull null
            val at = line.substring(0, tab).toLongOrNull() ?: return@mapNotNull null
            val query = line.substring(tab + 1).trim()
            if (query.isEmpty()) null else SearchHistoryEntry(query, at)
        }?.toList().orEmpty()

    private fun encodeHistory(entries: List<SearchHistoryEntry>): String =
        entries.joinToString("\n") { "${it.at}\t${it.query}" }

    companion object {
        const val NO_CHANGE = "\u0000"
        private val KEY_SERVER = stringPreferencesKey("server_base")
        private val KEY_USER_ID = stringPreferencesKey("user_id")
        private val KEY_USER_NAME = stringPreferencesKey("user_name")
        private val KEY_USER_EMAIL = stringPreferencesKey("user_email")
        private val KEY_USER_ADMIN = stringPreferencesKey("user_admin")
        private val KEY_DARK = booleanPreferencesKey("dark_mode")
        private val KEY_SCREENSHOT = booleanPreferencesKey("screenshot_protect")
        private val KEY_WIFI_ONLY = booleanPreferencesKey("wifi_only_upload")
        private val KEY_DEEP_LINK = stringPreferencesKey("pending_deep_link")
        private val KEY_SEARCH_HISTORY = stringPreferencesKey("search_history")
        private val KEY_INBOX_SPACE = stringPreferencesKey("inbox_space_id")
        private val KEY_HISTORY_DAYS = intPreferencesKey("search_history_days")

        const val HISTORY_OFF = -1
        const val HISTORY_FOREVER = 0
        const val HISTORY_DAYS_DEFAULT = 30
        private const val HISTORY_MAX = 100

        /** 规范化并校验服务地址；返回去掉尾部斜杠的 http(s) 地址。 */
        fun normalizeServer(raw: String): String? {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) return null
            if (!Regex("^https?://[^\\s/]+(/\\S*)?$", RegexOption.IGNORE_CASE).matches(trimmed)) return null
            return trimmed.trimEnd('/')
        }

        /** 用户输入地址 → API 根（补 /api/v1，已含则不重复）。 */
        fun apiBaseOf(server: String): String {
            val base = server.trimEnd('/')
            return if (base.endsWith("/api/v1")) base else "$base/api/v1"
        }

        fun hostOf(server: String): URI? = runCatching { URI(server) }.getOrNull()
    }
}
