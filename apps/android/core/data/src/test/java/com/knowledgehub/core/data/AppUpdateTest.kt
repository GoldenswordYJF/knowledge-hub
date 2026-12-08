package com.knowledgehub.core.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AppUpdateTest {
    private val origin = "https://kh.example.com"

    private fun json(s: String) = s.replace("\\", "\\\\").replace("\"", "\\\"")

    private fun manifest(
        versionCode: Long = 2,
        versionName: String = "1.1.0",
        apkFile: String = "kh-android-1.1.0.apk",
        sha256: String = "ABC123",
        notes: String = "修复若干问题",
    ) = """
        {"versionCode":$versionCode,"versionName":"${json(versionName)}","apkFile":"${json(apkFile)}","sha256":"${json(sha256)}","size":10,"notes":"${json(notes)}","extra":1}
    """.trimIndent()

    @Test
    fun newerVersionResolvesToServerHostedFile() {
        val update = parseUpdateManifest(manifest(), origin, currentVersionCode = 1)
        assertEquals(2L, update?.versionCode)
        assertEquals("1.1.0", update?.versionName)
        assertEquals("$origin/releases/android/kh-android-1.1.0.apk", update?.url)
        assertEquals("abc123", update?.sha256)
        assertEquals("修复若干问题", update?.notes)
    }

    @Test
    fun sameOrOlderVersionIsNotAnUpdate() {
        assertNull(parseUpdateManifest(manifest(versionCode = 1), origin, currentVersionCode = 1))
        assertNull(parseUpdateManifest(manifest(versionCode = 1), origin, currentVersionCode = 2))
    }

    @Test
    fun unsafeApkNamesAreRejected() {
        listOf("../x.apk", "a/b.apk", "a\\b.apk", "x.exe", "").forEach { name ->
            assertNull(name, parseUpdateManifest(manifest(apkFile = name), origin, currentVersionCode = 1))
        }
    }

    @Test
    fun badInputIsSilentlyIgnored() {
        assertNull(parseUpdateManifest("not json", origin, currentVersionCode = 1))
        assertNull(parseUpdateManifest(manifest(), "ftp://host", currentVersionCode = 1))
        assertNull(parseUpdateManifest("{}", origin, currentVersionCode = 1))
    }

    @Test
    fun originStripsPathAndTrailingSlash() {
        assertEquals("http://host:8080", originOfServer("http://host:8080/kh/"))
        assertEquals("https://kh.example.com", originOfServer("https://kh.example.com"))
        assertNull(originOfServer("kh.example.com"))
        assertNull(originOfServer(""))
    }
}
