package codes.t3.android.update

import codes.t3.android.BuildConfig
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request
import okio.ByteString.Companion.toByteString

internal class ApkDownloads(
    private val updatesDir: File,
    httpClient: OkHttpClient,
) {
    // The shared WebSocket client allows stalled reads to block all subsequent retries indefinitely.
    private val client = httpClient.newBuilder().readTimeout(30, TimeUnit.SECONDS).build()

    @Synchronized
    fun prepare(release: AppReleaseInfo, onProgress: (Float) -> Unit): File {
        updatesDir.mkdirs()
        val apkFile = File(updatesDir, "t3-android-${release.versionName}.apk")
        if (release.apkDigest != null && apkFile.matches(release)) return apkFile

        // A single writer can overwrite any partial download left by a process restart.
        val partial = File(updatesDir, "update.part")
        try {
            download(release, partial, onProgress)
            if (!partial.matches(release)) {
                throw IOException("The download doesn't match the release. Check for updates again.")
            }
            if (!partial.renameTo(apkFile)) throw IOException("Couldn't save the update.")
            return apkFile
        } finally {
            partial.delete()
        }
    }

    private fun File.matches(release: AppReleaseInfo): Boolean {
        val size = length()
        if (size == 0L || (release.sizeBytes > 0 && size != release.sizeBytes)) return false
        val expected = release.apkDigest ?: return true
        val hash = MessageDigest.getInstance("SHA-256")
        try {
            forEachBlock(64 * 1024) { bytes, count -> hash.update(bytes, 0, count) }
        } catch (_: FileNotFoundException) {
            // Android can evict a cached download between checking its size and opening it.
            return false
        }
        return "sha256:${hash.digest().toByteString().hex()}".equals(expected, ignoreCase = true)
    }

    private fun download(release: AppReleaseInfo, target: File, onProgress: (Float) -> Unit) {
        onProgress(0f)
        val req = Request.Builder()
            .url(release.apkUrl)
            .header("User-Agent", "T3-Android/${BuildConfig.VERSION_NAME}")
            .build()

        client.newCall(req).execute().use { resp ->
            if (resp.code != 200) {
                throw IOException("Download failed (HTTP ${resp.code})")
            }
            val body = resp.body ?: throw IOException("Empty APK response")
            val total = body.contentLength().takeIf { it > 0 } ?: release.sizeBytes
            body.byteStream().use { input ->
                target.outputStream().use { output ->
                    val buffer = ByteArray(16 * 1024)
                    var copied = 0L
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        output.write(buffer, 0, read)
                        copied += read
                        if (total > 0) {
                            onProgress((copied.toFloat() / total.toFloat()).coerceIn(0f, 1f))
                        }
                    }
                }
            }
        }
    }
}
