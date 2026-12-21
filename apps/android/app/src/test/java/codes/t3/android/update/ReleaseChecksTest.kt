package codes.t3.android.update

import java.io.IOException
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ReleaseChecksTest {
    private val release = AppReleaseInfo("android-v1.2.3", "1.2.3", "", "", 10, true)

    @Test fun paginationChoosesTheHighestVersionAcrossPagesAndBoundsTheSearch() = runTest {
        MockWebServer().use { server ->
            server.start()
            val client = OkHttpClient.Builder().addInterceptor { chain ->
                val request = chain.request()
                val url = server.url("/?${request.url.encodedQuery}")
                chain.proceed(request.newBuilder().url(url).build())
            }.build()
            fun next(page: Int) = "<https://api.github.com/repos/example/app/releases?page=$page>; rel=\"next\""
            fun apk(version: String, url: String) = MockResponse().setBody(
                """[{"tag_name":"android-v$version","assets":[{"name":"app.apk","browser_download_url":"$url"}]}]""",
            )
            server.enqueue(MockResponse().setBody("""[{"tag_name":"v1"}]""").addHeader("Link", next(2)))
            server.enqueue(apk("0.0.1", "old").addHeader("Link", next(3)))
            server.enqueue(apk("1.2.3", "new").addHeader("Link", next(4)))
            server.enqueue(apk("1.1.1", "backport"))
            assertEquals("new", AppUpdater.fetchAndroidRelease(client, "example/app")?.apkUrl)
            assertEquals(4, server.requestCount)
            for (page in 1..4) {
                val url = checkNotNull(server.takeRequest().requestUrl)
                assertEquals(page.toString(), url.queryParameter("page"))
            }
            for (page in 1..10) {
                server.enqueue(apk("1.2.3", "new").addHeader("Link", next(page + 1)))
            }
            server.enqueue(MockResponse().setBody("[]"))
            val failure = runCatching { AppUpdater.fetchAndroidRelease(client, "example/app") }.exceptionOrNull()
            assertEquals(IOException::class.java, failure?.javaClass)
            assertEquals(14, server.requestCount)
        }
    }

    @Test fun outOfOrderFeedChoosesHighestPublishedAndroidVersionWithAnApk() {
        val entries = Json.parseToJsonElement(
            """[
              {"tag_name":"android-v0.3.9","assets":[{"name":"old.apk","browser_download_url":"old"}]},
              {"tag_name":"android-v0.3.14","draft":true,"assets":[{"name":"draft.apk","browser_download_url":"draft"}]},
              {"tag_name":"android-v0.3.13","prerelease":true,"assets":[{"name":"test.apk","browser_download_url":"test"}]},
              {"tag_name":"android-v0.3.12","assets":[]},
              {"tag_name":"android-v0.3.11","assets":[{"name":"latest.APK","browser_download_url":"new"}]},
              {"tag_name":"android-v0.3.10","assets":[{"name":"older.apk","browser_download_url":"older"}]}
            ]""",
        ).jsonArray
        assertEquals("new", AppUpdater.latestRelease(entries, "0.3.9")?.apkUrl)
        assertEquals(false, AppUpdater.latestRelease(entries, "0.3.11")?.isNewer)
    }

    @Test fun foregroundChecksAreLimitedAndManualChecksAlwaysRefresh() = runTest {
        var time = 0L
        var requests = 0
        val checks = ReleaseChecks({ time }) {
            requests++
            if (requests == 1) release else release.copy(isNewer = false)
        }
        checks.check(manual = false)
        time = 3_599_999L
        checks.check(manual = false)
        assertEquals(1, requests)
        assertEquals(release, checks.available.value)
        time++
        checks.check(manual = false)
        assertNull(checks.available.value)
        checks.check(manual = true)
        assertEquals(3, requests)
    }

    @Test fun anOfflineStartBacksOffForFiveMinutesBeforeRetrying() = runTest {
        var time = 0L
        var requests = 0
        val checks = ReleaseChecks({ time }) {
            requests++
            if (requests == 1) throw IOException("offline")
            release
        }
        runCatching { checks.check(manual = false) }
        time = 299_999L
        checks.check(manual = false)
        assertEquals(1, requests)
        time++
        assertEquals(release, checks.check(manual = false))
        assertEquals(2, requests)
    }

    @Test fun failedRefreshKeepsAnAvailableUpdate() = runTest {
        var online = true
        val checks = ReleaseChecks({ 0L }) {
            if (!online) throw IOException("offline")
            release
        }
        checks.check(manual = false)
        online = false
        runCatching { checks.check(manual = true) }
        assertEquals(release, checks.available.value)
    }
}
