package codes.t3.android.protocol

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

internal data class ThreadSteering(
    val sessionId: String,
    val instanceId: String,
    val supported: Boolean,
    val whileWaiting: Boolean,
    val duringCompaction: Boolean,
) {
    companion object {
        fun afterUpdate(current: ThreadSteering?, session: JsonObject, attached: Boolean): ThreadSteering? {
            if (!attached && current != null && current.sessionId != session.string("id")) return current
            return fromSession(session)
        }

        fun fromSession(session: JsonObject): ThreadSteering? {
            if (session.string("status") in setOf("error", "stopped")) return null
            val turns = (session["capabilities"] as? JsonObject)?.get("turns") as? JsonObject ?: return null
            return ThreadSteering(
                sessionId = session.string("id") ?: return null,
                instanceId = session.string("providerInstanceId") ?: return null,
                supported = turns["supportsActiveSteering"] == JsonPrimitive(true) ||
                    (turns["supportsInterrupt"] == JsonPrimitive(true) &&
                        turns["supportsSteeringByInterruptRestart"] == JsonPrimitive(true)),
                whileWaiting = turns["activeSteeringRefusedWhileAwaitingUser"] != JsonPrimitive(true),
                duringCompaction = turns["activeSteeringDuringCompaction"] == JsonPrimitive(true),
            )
        }

        fun fromProjection(projection: JsonObject, runId: String?): ThreadSteering? {
            val run = projection.rows("runs").find { it.string("id") == runId }
            val providerThreadId = run?.string("providerThreadId")
                ?: (projection["thread"] as? JsonObject)?.string("activeProviderThreadId")
            val sessionId = projection.rows("providerThreads")
                .find { it.string("id") == providerThreadId }?.string("providerSessionId")
            val sessions = projection.rows("providerSessions")
            val session = if (sessionId != null) sessions.find { it.string("id") == sessionId }
            else sessions.lastOrNull { it.string("status") !in setOf("error", "stopped") }
            return session?.let(::fromSession)
        }

        private fun JsonObject.string(key: String) = (get(key) as? JsonPrimitive)?.contentOrNull
        private fun JsonObject.rows(key: String) = (get(key) as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
    }
}

internal fun ThreadRuntime.steerTarget(
    synced: Boolean,
    stopping: Boolean,
    waiting: Boolean,
    compacting: Boolean,
    policy: ThreadSteering?,
): String? {
    if (!synced || stopping || policy?.supported != true) return null
    if (waiting && !policy.whileWaiting) return null
    if (compacting && !policy.duringCompaction) return null
    return steerTargetRunId
}
