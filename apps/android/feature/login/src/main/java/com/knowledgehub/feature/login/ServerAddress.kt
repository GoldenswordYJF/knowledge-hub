package com.knowledgehub.feature.login

sealed interface ServerValidation {
    data class Valid(val normalized: String) : ServerValidation
    data class Invalid(val reason: Reason) : ServerValidation

    enum class Reason { EMPTY, MISSING_SCHEME }
}

private val serverPattern = Regex("^https?://[^\\s/]+(/\\S*)?$", RegexOption.IGNORE_CASE)

/**
 * 服务器地址没有默认值：空输入和缺少 http(s):// 都必须停在登录页。
 * 合法地址去掉尾部斜杠后落盘，保证同一地址只存一种形态。
 */
fun validateServerAddress(raw: String): ServerValidation {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return ServerValidation.Invalid(ServerValidation.Reason.EMPTY)
    if (!serverPattern.matches(trimmed)) {
        return ServerValidation.Invalid(ServerValidation.Reason.MISSING_SCHEME)
    }
    return ServerValidation.Valid(trimmed.trimEnd('/'))
}
