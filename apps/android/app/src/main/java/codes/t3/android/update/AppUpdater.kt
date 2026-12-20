package codes.t3.android.update

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import codes.t3.android.BuildConfig
import codes.t3.android.protocol.T3AuthClient
import java.io.File
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import okhttp3.OkHttpClient
import okhttp3.Request

data class AppReleaseInfo(
    val tagName: String,
    val versionName: String,
    val notes: String,
    val apkUrl: String,
    val sizeBytes: Long,
    val isNewer: Boolean,
    val apkDigest: String? = null,
)

internal class ReleaseChecks(
    private val now: () -> Long = android.os.SystemClock::elapsedRealtime,
    private val fetch: suspend () -> AppReleaseInfo?,
) {
    private val lock = Mutex()
    private var nextCheck = 0L
    private val latest = MutableStateFlow<AppReleaseInfo?>(null)
    val available = latest.asStateFlow()

    suspend fun check(manual: Boolean): AppReleaseInfo? = lock.withLock {
        val time = now()
        if (!manual && time < nextCheck) return@withLock latest.value
        nextCheck = time + TimeUnit.MINUTES.toMillis(5)
        fetch().also { release ->
            nextCheck = time + TimeUnit.HOURS.toMillis(1)
            latest.value = release?.takeIf { it.isNewer }
        }
    }
}

class AppUpdater(
    private val context: Context,
    private val httpClient: OkHttpClient,
    private val repoSlug: String = "greaber/t3code",
) {
    private val downloads by lazy { ApkDownloads(File(context.cacheDir, "updates"), httpClient) }
    internal val checks = ReleaseChecks(fetch = ::fetchRelease)

    private suspend fun fetchRelease(): AppReleaseInfo? = withContext(Dispatchers.IO) {
        fetchAndroidRelease(httpClient, repoSlug)
    }

    suspend fun downloadAndInstall(
        release: AppReleaseInfo,
        onProgress: (Float) -> Unit,
    ) {
        val apkUri = withContext(Dispatchers.IO) {
            val apkFile = downloads.prepare(release, onProgress)
            FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
        }
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(apkUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        context.startActivity(installIntent)
    }

    companion object {
        internal suspend fun fetchAndroidRelease(
            httpClient: OkHttpClient,
            repoSlug: String,
        ): AppReleaseInfo? {
            val current = BuildConfig.VERSION_NAME
            var best: AppReleaseInfo? = null
            // GitHub orders by release creation time. A backport can precede a newer version.
            for (page in 1..10) {
                currentCoroutineContext().ensureActive()
                val request = Request.Builder()
                    .url("https://api.github.com/repos/$repoSlug/releases?per_page=100&page=$page")
                    .header("Accept", "application/vnd.github+json")
                    .header("User-Agent", "T3-Android/$current")
                    .build()
                httpClient.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) throw IOException("Update check failed (${response.code})")
                    val body = response.body?.string().orEmpty()
                    val releases = T3AuthClient.DefaultJson.parseToJsonElement(body).jsonArray
                    val candidate = latestRelease(releases, current)
                    val previous = best
                    if (candidate != null && (previous == null || isVersionNewer(candidate.versionName, previous.versionName))) {
                        best = candidate
                    }
                    if (response.headers("Link").none { it.contains("rel=\"next\"") }) return best
                }
            }
            throw IOException("Update check exceeded the release page limit")
        }

        private val androidTag = Regex("""android-v?([0-9]+[.][0-9]+[.][0-9]+)""")

        internal fun latestRelease(releases: JsonArray, current: String): AppReleaseInfo? {
            var best: AppReleaseInfo? = null
            for (elem in releases) {
                val rel = elem as? JsonObject ?: continue
                val tag = rel["tag_name"]?.jsonPrimitive?.contentOrNull ?: continue
                if (rel["draft"]?.jsonPrimitive?.booleanOrNull == true ||
                    rel["prerelease"]?.jsonPrimitive?.booleanOrNull == true
                ) continue
                val versionName = androidTag.matchEntire(tag)?.groupValues?.get(1) ?: continue
                if (best != null && !isVersionNewer(versionName, best.versionName)) continue
                val assets = rel["assets"] as? JsonArray ?: continue
                val apkAsset = assets.firstOrNull { assetElem ->
                    val name = (assetElem as? JsonObject)?.get("name")?.jsonPrimitive?.contentOrNull
                    name != null && name.endsWith(".apk", ignoreCase = true)
                } as? JsonObject ?: continue

                val downloadUrl = apkAsset["browser_download_url"]?.jsonPrimitive?.contentOrNull
                    ?: continue
                val sizeBytes = apkAsset["size"]?.jsonPrimitive?.longOrNull ?: 0L
                val notes = rel["body"]?.jsonPrimitive?.contentOrNull.orEmpty()
                best = AppReleaseInfo(
                    tagName = tag,
                    versionName = versionName,
                    notes = notes,
                    apkUrl = downloadUrl,
                    sizeBytes = sizeBytes,
                    isNewer = isVersionNewer(versionName, current),
                    apkDigest = apkAsset["digest"]?.jsonPrimitive?.contentOrNull,
                )
            }
            return best
        }

        internal fun isVersionNewer(candidate: String, current: String): Boolean {
            val cParts = candidate.split('.', '-').mapNotNull { it.toIntOrNull() }
            val curParts = current.split('.', '-').mapNotNull { it.toIntOrNull() }
            val max = maxOf(cParts.size, curParts.size)
            for (i in 0 until max) {
                val a = cParts.getOrElse(i) { 0 }
                val b = curParts.getOrElse(i) { 0 }
                if (a != b) return a > b
            }
            return candidate != current && candidate > current
        }
    }
}
