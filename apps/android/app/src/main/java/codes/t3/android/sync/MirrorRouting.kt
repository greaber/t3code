package codes.t3.android.sync

import codes.t3.android.data.EnvironmentSummary
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull

internal fun activeEnvironmentIds(enabledIds: Collection<String>, meshEnabled: Boolean): Set<String> =
    enabledIds.filterTo(linkedSetOf()) { meshEnabled || !it.startsWith("t3link:") }

internal fun serverEnvironmentId(config: JsonObject): String? =
    (config["environment"] as? JsonObject)?.string("environmentId")

private fun JsonObject.string(key: String) =
    (get(key) as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.ifEmpty { null }

data class ClusterMirrorSearchHit(
    val nodeId: String,
    val environmentId: String?,
    val nodeLabel: String,
    val threadId: String,
    val title: String,
    val snippet: String,
    val updatedUnixMs: Long,
) {
    val sourceId get() = environmentId ?: nodeId
}

internal fun parseClusterMirrorHit(obj: JsonObject): ClusterMirrorSearchHit? {
    val nodeId = obj.string("nodeId") ?: return null
    return ClusterMirrorSearchHit(
        nodeId = nodeId,
        environmentId = obj.string("environmentId"),
        nodeLabel = obj.string("nodeLabel") ?: nodeId,
        threadId = obj.string("threadId") ?: return null,
        title = obj.string("title") ?: "Untitled thread",
        snippet = obj.string("snippet").orEmpty(),
        updatedUnixMs = (obj["updatedUnixMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
    )
}

internal data class MirrorRoutes(
    val activeIds: Set<String> = emptySet(),
    private val canonicalIds: Map<String, String> = emptyMap(),
) {
    // Direct pairings have random local IDs. Only mesh keys carry a usable node ID.
    fun sourceId(localId: String): String? = canonicalIds[localId]
        ?: localId.takeIf { it.startsWith("t3link:") }?.removePrefix("t3link:")?.ifEmpty { null }

    fun destination(hit: ClusterMirrorSearchHit, byId: Map<String, EnvironmentSummary>): EnvironmentSummary? {
        val meshId = "t3link:${hit.nodeId}"
        val environmentId = hit.environmentId ?: canonicalIds[meshId]
        return activeIds.asSequence().filter { id ->
            val canonicalId = canonicalIds[id]
            if (canonicalId == null) id == meshId else canonicalId == environmentId
        }.mapNotNull(byId::get).maxByOrNull { it.connectionState == "connected" }
    }

    /** The connection to use for a server another client named, or null if this phone has none. */
    fun connectionTo(environmentId: String, servers: Collection<EnvironmentSummary>): EnvironmentSummary? =
        servers.filter { it.id in activeIds && canonicalIds[it.id] == environmentId }
            .maxByOrNull { it.connectionState == "connected" }

    fun resumeTargets(servers: Collection<EnvironmentSummary>, source: String): List<EnvironmentSummary> =
        servers.filter { server ->
            server.id in activeIds && server.connectionState == "connected" &&
                server.id != "t3link:$source" && sourceId(server.id) != source
        }
}
