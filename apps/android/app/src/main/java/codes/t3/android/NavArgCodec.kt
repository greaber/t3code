package codes.t3.android

import java.util.Base64

/**
 * Encodes Compose Navigation route arguments into URL-safe Base64 tokens so values containing
 * percent-encoded sequences (like MCP thread IDs with `%3A`), slashes, or empty strings survive
 * AndroidX Navigation's internal `Uri.decode` untouched.
 */
object NavArgCodec {
    private const val PREFIX = "b64_"

    fun encode(value: String): String {
        val encoded = Base64.getUrlEncoder()
            .withoutPadding()
            .encodeToString(value.toByteArray(Charsets.UTF_8))
        return "$PREFIX$encoded"
    }

    fun decode(encoded: String): String {
        if (!encoded.startsWith(PREFIX)) return encoded
        val payload = encoded.removePrefix(PREFIX)
        return runCatching {
            String(Base64.getUrlDecoder().decode(payload), Charsets.UTF_8)
        }.getOrElse { encoded }
    }
}
