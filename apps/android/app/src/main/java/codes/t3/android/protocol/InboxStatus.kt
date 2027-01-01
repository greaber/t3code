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

/** The background work that holds a thread. An unnamed task is blank. */
@Serializable
data class HeldWork(val agents: Int = 0, val pullRequests: Int = 0, val tasks: List<String> = emptyList())

class InboxConverters {
    @TypeConverter fun encode(value: InboxStatus): String = Json.encodeToString(value)
    @TypeConverter fun decode(value: String): InboxStatus = Json.decodeFromString(value)
    @TypeConverter fun encodeHeld(value: HeldWork): String = Json.encodeToString(value)
    @TypeConverter fun decodeHeld(value: String): HeldWork = Json.decodeFromString(value)
    @TypeConverter fun encodeLines(value: List<String>): String = Json.encodeToString(value)
    @TypeConverter fun decodeLines(value: String): List<String> = Json.decodeFromString(value)
}
