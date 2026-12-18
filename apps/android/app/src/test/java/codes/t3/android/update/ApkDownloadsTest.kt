package codes.t3.android.update

import java.io.IOException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ApkDownloadsTest {
    @get:Rule val cache = TemporaryFolder()
    @get:Rule val server = MockWebServer()

    private val client = OkHttpClient()

    private fun release(): AppReleaseInfo {
        val feed = Json.parseToJsonElement(
            """[{"tag_name":"android-v1.2.3","assets":[{
                "name":"update.apk","browser_download_url":"${server.url("/update.apk")}","size":3,
                "digest":"sha256:dd37c2d7274f7ea982cb83390c36918fee9ce8889073c44b68cdc00bdb8c3e04"
            }]}]""",
        ).jsonArray
        return checkNotNull(AppUpdater.latestRelease(feed, "1.2.2"))
    }

    @Test fun retryAfterReturningFromInstallerUsesSavedApkEvenAfterRestart() {
        server.enqueue(MockResponse().setBody("apk"))
        server.enqueue(MockResponse().setResponseCode(503))

        val first = ApkDownloads(cache.root, client).prepare(release()) {}
        val retry = ApkDownloads(cache.root, client).prepare(release()) {
            error("A cached install should not show download progress")
        }

        assertEquals(1, server.requestCount)
        assertEquals(first, retry)
        assertEquals("apk", retry.readText())
    }

    @Test fun sameSizeCorruptionOfSavedApkTriggersNewDownload() {
        val downloads = ApkDownloads(cache.root, client)
        server.enqueue(MockResponse().setBody("apk"))
        server.enqueue(MockResponse().setBody("apk"))
        downloads.prepare(release()) {}.writeText("bad")

        assertEquals("apk", downloads.prepare(release()) {}.readText())
        assertEquals(2, server.requestCount)
    }

    @Test fun incompleteAndIncorrectDownloadsNeverReachInstallerOrCache() {
        val downloads = ApkDownloads(cache.root, client)
        for (body in listOf("ap", "bad")) {
            server.enqueue(MockResponse().setBody(body))
            assertThrows(IOException::class.java) { downloads.prepare(release()) {} }
            assertTrue(cache.root.listFiles()!!.isEmpty())
        }
    }

    @Test fun withoutPublishedDigestEachInstallNeedsFreshBytes() {
        val downloads = ApkDownloads(cache.root, client)
        val release = release().copy(apkDigest = null)
        server.enqueue(MockResponse().setBody("apk"))
        server.enqueue(MockResponse().setBody("new"))

        downloads.prepare(release) {}
        assertEquals("new", downloads.prepare(release) {}.readText())
    }
}
