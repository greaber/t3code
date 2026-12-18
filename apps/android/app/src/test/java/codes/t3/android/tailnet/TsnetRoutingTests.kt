package codes.t3.android.tailnet

import codes.t3.android.data.TailnetEntity
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TsnetRoutingTests {
    @Test
    fun metadataFromHelperDoesNotTriggerAnotherHelperRefresh() = runTest {
        val initial = TailnetEntity("tn:office", "Tailnet")
        val running = initial.copy(label = "Office", tailnetName = "Office", selfIp = "100.80.1.2")
        val renamed = running.copy(hostname = "new-phone")
        val refreshed = flowOf(
            listOf(initial),
            listOf(running),
            listOf(running.copy(magicDnsSuffix = "office.ts.net")),
            listOf(renamed),
            listOf(renamed.copy(enabled = false)),
            emptyList(),
            listOf(renamed),
        ).reconciliationChanges().toList()
        assertEquals(listOf(listOf(initial), listOf(renamed), emptyList(), listOf(renamed)), refreshed)
    }

    private val workTailnet = TailnetRuntimeState(
        id = "tn:work",
        status = "running",
        tailnetName = "respeecher.com",
        magicDnsSuffix = "tail82c96.ts.net",
        selfIp = "100.80.1.2",
        proxyPort = 41001,
    )

    private val personalTailnet = TailnetRuntimeState(
        id = "tn:personal",
        status = "running",
        tailnetName = "grant.reaber@gmail.com",
        magicDnsSuffix = "tail6d5af7.ts.net",
        selfIp = "100.94.1.2",
        proxyPort = 41002,
    )

    @Test
    fun `routes work and personal hosts to their matching tailnets by MagicDNS suffix`() {
        val runtimes = listOf(workTailnet, personalTailnet)

        val j5 = TsnetManager.resolveTailnetForHost("j5.tail82c96.ts.net", null, runtimes)
        assertEquals("tn:work", j5?.id)

        val hetz = TsnetManager.resolveTailnetForHost("hetz.tail6d5af7.ts.net", null, runtimes)
        assertEquals("tn:personal", hetz?.id)

        val lan = TsnetManager.resolveTailnetForHost("192.168.1.50", null, runtimes)
        assertNull(lan)
    }

    @Test
    fun `respects explicit tailnet override and falls back cleanly for single tailnet CGNAT IPs`() {
        val runtimes = listOf(workTailnet, personalTailnet)

        val explicit = TsnetManager.resolveTailnetForHost("100.110.150.32", "tn:work", runtimes)
        assertEquals("tn:work", explicit?.id)

        val single = TsnetManager.resolveTailnetForHost("100.110.150.32", null, listOf(workTailnet))
        assertEquals("tn:work", single?.id)

        assertTrue(TsnetManager.isTailscaleCgnatIp("100.110.150.32"))
        assertFalse(TsnetManager.isTailscaleCgnatIp("100.63.0.1"))
        assertFalse(TsnetManager.isTailscaleCgnatIp("192.168.1.1"))
    }
}
