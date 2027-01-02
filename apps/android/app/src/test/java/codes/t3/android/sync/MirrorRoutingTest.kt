package codes.t3.android.sync

import codes.t3.android.data.EnvironmentSummary
import codes.t3.android.data.distinguishServers
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MirrorRoutingTest {
    private val desktop = EnvironmentSummary("env:local", "Desktop", "connected")
    private val sleeping = EnvironmentSummary("t3link:laptop", "Laptop", "asleep")
    private val meshDesktop = EnvironmentSummary("t3link:desktop", "Desktop via mesh", "connected")
    private val servers = listOf(desktop, sleeping, meshDesktop)
    private val enabled = servers.map { it.id }
    private val canonical = mapOf(desktop.id to "server-desktop", meshDesktop.id to "server-desktop")

    @Test
    fun serversWithTheSameLabelShowDifferentPortsWithoutUrlCredentials() {
        val a = desktop.copy(label = "host", baseUrl = "http://host:9211")
        val b = a.copy(id = "env:b", baseUrl = "http://name@host:9212/a?pair=ignore")
        val c = a.copy(id = "env:c")
        assertEquals(
            listOf("host:9211", "host:9212", "Laptop"),
            listOf(a,b,sleeping).distinguishServers().map { it.label },
        )
        assertEquals(2, listOf(a,c).distinguishServers().distinctBy { it.label }.size)
        assertEquals(listOf(a), listOf(a).distinguishServers())
    }

    @Test
    fun disablingMeshOnlySuspendsMeshSessionsAndRestoresEnabledServers() {
        val directOnly = activeEnvironmentIds(enabled, meshEnabled = false)
        assertEquals(setOf(desktop.id), directOnly)
        assertEquals(emptySet<String>(), activeEnvironmentIds(listOf(sleeping.id), meshEnabled = false))
        assertEquals(enabled.toSet(), activeEnvironmentIds(enabled, meshEnabled = true))
        assertEquals(setOf(desktop.id, sleeping.id), activeEnvironmentIds(enabled.dropLast(1), meshEnabled = true))
    }

    @Test
    fun configResolvesOldAndNewPairingsWithoutUsingLocalKeysForResume() {
        val config = Json.parseToJsonElement("""{"environment":{"environmentId":"server-desktop"}}""").jsonObject
        val routes = MirrorRoutes(enabled.toSet(), canonical)
        assertEquals("server-desktop", serverEnvironmentId(config))
        assertEquals("server-desktop", routes.sourceId(desktop.id))
        assertEquals(routes.sourceId(desktop.id), routes.sourceId(meshDesktop.id))
        assertEquals("laptop", routes.sourceId(sleeping.id))
        val offline = desktop.copy(connectionState = "offline")
        assertEquals(meshDesktop, routes.connectionTo("server-desktop", listOf(offline, sleeping, meshDesktop)))
        assertNull(routes.connectionTo("server-elsewhere", servers))
        assertNull(routes.sourceId("env:waiting-for-first-config"))
        assertEquals(emptyList<EnvironmentSummary>(), routes.resumeTargets(servers, "server-desktop"))
    }

    @Test
    fun mirrorResultsUseConfiguredDestinationsAndOfferResumeForUnknownNodes() {
        val direct = MirrorRoutes(setOf(desktop.id), canonical)
        val byId = servers.associateBy { it.id }
        val hit = parseClusterMirrorHit(Json.parseToJsonElement(
            """{"nodeId":"desktop","environmentId":"server-desktop","threadId":"t","title":"Test"}""",
        ).jsonObject)!!
        assertEquals(desktop, direct.destination(hit, byId))
        val laptop = hit.copy(nodeId = "laptop", environmentId = null)
        assertNull(direct.destination(laptop, byId))
        assertEquals(listOf(desktop), direct.resumeTargets(servers, laptop.sourceId))
        val mesh = MirrorRoutes(enabled.toSet(), canonical)
        assertEquals(sleeping, mesh.destination(laptop, byId))
        assertNull(mesh.destination(hit.copy(nodeId = "elsewhere", environmentId = "env:local"), byId))
        assertNull(mesh.destination(hit.copy(environmentId = "different-desktop"), byId))
    }
}
