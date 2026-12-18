package codes.t3.android.update

import java.io.IOException
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ReleaseChecksTest {
    private val release = AppReleaseInfo("android-v1.2.3", "1.2.3", "", "", 10, true)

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
