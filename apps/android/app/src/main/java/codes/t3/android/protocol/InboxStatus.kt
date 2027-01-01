package codes.t3.android.protocol

import androidx.room.TypeConverter
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/** What a thread's agent says it wants from the user or waits for: OrchestrationV2InboxStatus in packages/contracts. */
@Serializable
data class InboxStatus(
    val asks: List<String> = emptyList(),
    val waitingFor: List<Wait> = emptyList(),
    val followUps: List<String> = emptyList(),
    val askedAt: Long? = null,
) {
    @Serializable
    data class Wait(val what: String, val until: Long)
}

/** A line of a thread's card that the user can take off it: OrchestrationV2InboxLine in packages/contracts. */
data class InboxLine(val kind: Kind, val text: String) {
    enum class Kind(val wire: String) { Ask("ask"), FollowUp("follow-up") }
}

/** The background work that holds a thread. An unnamed task is blank. */
@Serializable
data class HeldWork(val agents: Int = 0, val pullRequests: Int = 0, val tasks: List<String> = emptyList())

/** Ignores fields a newer build stored, so a downgrade can still read the list. */
private val storedJson = Json { ignoreUnknownKeys = true }

class InboxConverters {
    @TypeConverter fun encode(value: InboxStatus): String = storedJson.encodeToString(value)
    @TypeConverter fun decode(value: String): InboxStatus = storedJson.decodeFromString(value)
    @TypeConverter fun encodeHeld(value: HeldWork): String = storedJson.encodeToString(value)
    @TypeConverter fun decodeHeld(value: String): HeldWork = storedJson.decodeFromString(value)
    @TypeConverter fun encodeLines(value: List<String>): String = storedJson.encodeToString(value)
    @TypeConverter fun decodeLines(value: String): List<String> = storedJson.decodeFromString(value)
}
