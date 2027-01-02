package codes.t3.android.ui.components

import java.net.URLDecoder

internal sealed interface MarkdownLink {
    data class Web(val url: String) : MarkdownLink
    /** A file on the thread's server. A relative path starts at the thread's workspace. */
    data class File(val path: String, val line: Int?) : MarkdownLink
    /** [environmentId] is the server's own ID, or null for the server the message came from. */
    data class Thread(val environmentId: String?, val threadId: String) : MarkdownLink
}

private const val THREAD_V1 = "t3-thread://v1/"
private const val THREAD_V2 = "t3-thread://v2/"
private const val HOSTED_THREAD = "https://app.t3.codes/threads/"
private val webLink = Regex("^(https?://|mailto:).+", RegexOption.IGNORE_CASE)
private val otherScheme = Regex("^[A-Za-z][A-Za-z0-9+.-]+:(?!\\d).*")
private val filePosition = Regex("^(.+?)(?::(\\d+)(?:[:-]\\d+)*)?$")
private val lineAnchor = Regex("^L(\\d+).*")

/** Reads a link the way the other clients do, or returns null if this app can't open it. */
internal fun markdownLink(href: String): MarkdownLink? = when {
    // Thread IDs can contain percent escapes of their own, so only the hosted form is decoded.
    href.startsWith(THREAD_V1) -> threadLink(null, href.removePrefix(THREAD_V1))
    href.startsWith(THREAD_V2) -> href.removePrefix(THREAD_V2).let { threadLink(it.substringBefore('/'), it.substringAfter('/', "")) }
    href.startsWith(HOSTED_THREAD) -> href.removePrefix(HOSTED_THREAD).let {
        threadLink(it.substringBefore('/').percentDecoded(), it.substringAfter('/', "").percentDecoded())
    } ?: MarkdownLink.Web(href)
    webLink.matches(href) -> MarkdownLink.Web(href)
    else -> fileLink(href)
}

private fun threadLink(environmentId: String?, threadId: String) =
    if (environmentId?.isBlank() == true || threadId.isBlank()) null else MarkdownLink.Thread(environmentId, threadId)

private fun fileLink(href: String): MarkdownLink.File? {
    val target = if (href.startsWith("file://", ignoreCase = true)) "/" + href.drop(7).substringAfter('/', "") else href
    if (target.startsWith("//") || otherScheme.matches(target)) return null
    val match = filePosition.matchEntire(target.substringBefore('#').substringBefore('?').percentDecoded()) ?: return null
    val line = match.groupValues[2].ifEmpty { lineAnchor.find(target.substringAfter('#', ""))?.groupValues?.get(1) }
    return MarkdownLink.File(match.groupValues[1], line?.toIntOrNull())
}

private fun String.percentDecoded() = try {
    URLDecoder.decode(replace("+", "%2B"), "UTF-8")
} catch (_: IllegalArgumentException) {
    this
}
