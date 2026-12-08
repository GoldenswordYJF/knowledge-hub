package com.knowledgehub.feature.login

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerAddressTest {

    @Test
    fun `empty input is rejected`() {
        assertEquals(
            ServerValidation.Invalid(ServerValidation.Reason.EMPTY),
            validateServerAddress("   "),
        )
    }

    @Test
    fun `address without scheme is rejected`() {
        assertEquals(
            ServerValidation.Invalid(ServerValidation.Reason.MISSING_SCHEME),
            validateServerAddress("kh.example.com"),
        )
    }

    @Test
    fun `lan address is accepted and trailing slash removed`() {
        val result = validateServerAddress("http://10.0.2.2:4000/")
        assertTrue(result is ServerValidation.Valid)
        assertEquals("http://10.0.2.2:4000", (result as ServerValidation.Valid).normalized)
    }

    @Test
    fun `https address with path is kept`() {
        val result = validateServerAddress("HTTPS://kh.example.com/api")
        assertTrue(result is ServerValidation.Valid)
        assertEquals("HTTPS://kh.example.com/api", (result as ServerValidation.Valid).normalized)
    }

    @Test
    fun `whitespace inside address is rejected`() {
        assertEquals(
            ServerValidation.Invalid(ServerValidation.Reason.MISSING_SCHEME),
            validateServerAddress("http://kh example.com"),
        )
    }
}
