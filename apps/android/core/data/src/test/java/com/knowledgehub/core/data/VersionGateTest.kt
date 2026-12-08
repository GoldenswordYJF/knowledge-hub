package com.knowledgehub.core.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class VersionGateTest {

    @Test
    fun compareVersionsHandlesSegments() {
        assertTrue(compareVersions("1.0.0", "1.0.1") < 0)
        assertTrue(compareVersions("1.0.10", "1.0.9") > 0)
        assertTrue(compareVersions("1.1", "1.1.0") == 0)
        assertTrue(compareVersions("2", "1.9.9") > 0)
    }

    @Test
    fun compareVersionsIgnoresSuffix() {
        assertEquals(0, compareVersions("1.0.0-debug", "1.0.0"))
        assertTrue(compareVersions("1.0.0", "1.0.0-beta2") == 0)
    }

    @Test
    fun compareVersionsHandlesGarbage() {
        assertEquals(0, compareVersions("", ""))
        assertTrue(compareVersions("abc", "1") < 0)
    }
}
