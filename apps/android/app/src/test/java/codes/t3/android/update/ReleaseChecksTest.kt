package codes.t3.android.update

import java.io.IOException
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ReleaseChecksTest {
    private val release = AppReleaseInfo("android-v1.2.3", "1.2.3", "", "", 10, true)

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
