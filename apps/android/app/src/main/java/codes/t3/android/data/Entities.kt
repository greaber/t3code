package codes.t3.android.data

import androidx.room.ColumnInfo
import androidx.room.Embedded
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey
import androidx.room.TypeConverter
import androidx.room.TypeConverters
import codes.t3.android.protocol.HeldWork
import codes.t3.android.protocol.InboxConverters
import codes.t3.android.protocol.InboxStatus
import codes.t3.android.protocol.RecordingTranscript
import codes.t3.android.protocol.UserQuestion
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

@Entity(tableName = "tailnets")
data class TailnetEntity(
    @PrimaryKey val id: String,
    val label: String,
    val hostname: String = "t3-android",
    val enabled: Boolean = true,
    val tailnetName: String? = null,
    val magicDnsSuffix: String? = null,
    val selfIp: String? = null,
    val createdAt: Long = System.currentTimeMillis(),
)

@Entity(tableName = "environments")
data class EnvironmentEntity(
    @PrimaryKey val id: String,
    val label: String,
    val baseUrl: String,
    val accessToken: String,
    val enabled: Boolean = true,
    val tailnetId: String? = null,
    val lastShellSequence: Long? = null,
    val connectionState: String = "disconnected", // "connecting" | "connected" | "reconnecting" | "offline" | "auth_error"
    val lastError: String? = null,
    val lastConnectedAt: Long? = null,
    val providersJson: String? = null,
    val supportsBatchSync: Boolean = true,
    val createdAt: Long = System.currentTimeMillis(),
)

@Entity(
    tableName = "projects",
    primaryKeys = ["environmentId", "projectId"],
    indices = [Index(value = ["environmentId", "updatedAt"])],
)
data class ProjectEntity(
    val environmentId: String,
    val projectId: String,
    val title: String,
    val workspaceRoot: String,
    val defaultModelInstanceId: String?,
    val defaultModel: String?,
    val pinnedAt: Long?,
    val archivedAt: Long?,
    val updatedAt: Long,
)

@Entity(
    tableName = "threads",
    primaryKeys = ["environmentId", "threadId"],
    indices = [
        Index(value = ["environmentId", "updatedAt"]),
        Index(value = ["archivedAt", "updatedAt"]),
        Index(value = ["hasPendingRequest", "updatedAt"]),
    ],
)
data class ThreadEntity(
    val environmentId: String,
    val threadId: String,
    val projectId: String,
    val title: String,
    val status: String,
    val branch: String?,
    val worktreePath: String?,
    val providerInstanceId: String,
    val model: String,
    val modelOptionsJson: String?,
    val runtimeMode: String,
    val interactionMode: String,
    val activeRunId: String?,
    val latestVisibleMessageText: String?,
    val latestVisibleMessageRole: String?,
    val hasPendingRequest: Boolean,
    val pendingRequestKind: String?,
    val pendingRequestId: String?,
    val hasActionablePlan: Boolean,
    val pinnedAt: Long?,
    val archivedAt: Long?,
    val settledOverride: String?,
    val settledAt: Long?,
    val linkedPrUrl: String?,
    val linkedPrNumber: Int?,
    val linkedPrState: String?,
    val isSubagent: Boolean = false,
    val lastSyncedSequence: Long? = null,
    // Null means a pre-upgrade cache with unknown bounds. Empty means the beginning was reached.
    val historyCursor: String? = null,
    val updatedAt: Long,
    val createdAt: Long,
    val lastVisitedAt: Long?,
    @Embedded val sidebar: SidebarInfo = SidebarInfo(),
)

data class SidebarInfo(
    val pinOrderKey: String? = null,
    val activeOrderKey: String? = null,
    val unsettledAt: Long? = null,
    val requestedAt: Long? = null,
    val completedAt: Long? = null,
    val sentAt: Long? = null,
    val activityAt: Long? = null,
    val snoozedAt: Long? = null,
    val snoozedUntil: Long? = null,
    val questionAt: Long? = null,
    /** What the pending question request asks; null when the server doesn't say. */
    @field:TypeConverters(InboxConverters::class) val questions: List<String>? = null,
    val parentEnvironmentId: String? = null,
    val parentThreadId: String? = null,
    val continuedEnvironmentId: String? = null,
    val continuedThreadId: String? = null,
    val sidebarStatus: String? = null,
    val childRunLive: Boolean? = null,
    val sideChat: Boolean? = null,
    val hasGuestRequest: Boolean? = null,
    val blockedOnThreadWait: Boolean? = null,
    val hasError: Boolean? = null,
    val quietStop: Boolean? = null,
    /** The thread's suggestion as the server sent it; see ThreadSuggestion. */
    val suggestionJson: String? = null,
    @field:TypeConverters(InboxConverters::class) val inboxStatus: InboxStatus? = null,
    @field:TypeConverters(InboxConverters::class) val heldWork: HeldWork? = null,
    /** When the run that answers the user's last message ended; sent only while the thread reports a wait. */
    val answeredAt: Long? = null,
    /** When the user last had the thread open: 0 for never, null if its server doesn't say. */
    val lastOpenedAt: Long? = null,
) {
    // A delegate's link may still be answerable after it has returned its result.
    fun finishedDelegateCard(kind: String?) =
        kind == "user_only" && parentThreadId != null && sideChat != true && childRunLive == false
}

@Entity(
    tableName = "thread_items",
    primaryKeys = ["environmentId", "threadId", "itemId"],
    indices = [Index(value = ["environmentId", "threadId", "ordinal", "createdAt"])],
)
data class ThreadItemEntity(
    val environmentId: String,
    val threadId: String,
    val itemId: String,
    val ordinal: Int,
    val type: String,
    val role: String,
    val title: String?,
    val text: String,
    val detailJson: String?,
    val streaming: Boolean,
    val status: String?,
    val createdAt: Long,
    val updatedAt: Long,
    @field:TypeConverters(RecordingTranscriptConverter::class)
    val recordingTranscripts: List<RecordingTranscript>? = null,
)

class RecordingTranscriptConverter {
    @TypeConverter fun encode(value: List<RecordingTranscript>): String = Json.encodeToString(value)
    @TypeConverter fun decode(value: String): List<RecordingTranscript> = Json.decodeFromString(value)
}

internal val ThreadItemEntity.isQueuedPrompt: Boolean
    get() = type == "user_message" && (status == "queued" || status == "held")

// The turn owns ordering and metadata. Its text can be omitted when the message event
// already supplied it, and replay can deliver that message again after the turn.
internal fun ThreadItemEntity.mergeMessage(existing: ThreadItemEntity?, isFallback: Boolean): ThreadItemEntity {
    if (existing == null) return this
    // A queued run can arrive before the message, or retain a pending turn from a requeued steer.
    if (existing.isQueuedPrompt && (isFallback || status == "pending")) {
        if (updatedAt < existing.updatedAt) return existing
        if (detailJson != existing.detailJson) return this
        return copy(ordinal = existing.ordinal, status = existing.status, text = text.ifEmpty { existing.text })
    }
    // Queued edits and streaming replies can precede their first turn item.
    if (isFallback && existing.status == null) {
        return if (updatedAt >= existing.updatedAt) copy(ordinal = existing.ordinal) else existing
    }
    val turn = if (isFallback) existing else this
    val message = if (isFallback) this else existing
    if (turn.type == "assistant_message" && turn.status == "cancelled") return turn
    return if (turn.text.isEmpty() && message.text.isNotEmpty()) turn.copy(text = message.text) else turn
}

@Entity(
    tableName = "pending_requests",
    primaryKeys = ["environmentId", "threadId", "requestId"],
    indices = [Index(value = ["status", "createdAt"])],
)
data class PendingRequestEntity(
    val environmentId: String,
    val threadId: String,
    val requestId: String,
    val kind: String,
    val title: String,
    val prompt: String?,
    val reason: String?,
    val payloadJson: String,
    val status: String,
    val createdAt: Long,
    // A verification read can be newer than the thread's replay cursor.
    @ColumnInfo(defaultValue = "0") val observedSequence: Long = 0,
)

@Entity(
    tableName = "outbox_messages",
    indices = [Index(value = ["environmentId", "threadId", "createdAt"])],
)
data class OutboxEntity(
    @PrimaryKey val commandId: String,
    val environmentId: String,
    val threadId: String,
    val messageId: String,
    val text: String,
    val dispatchMode: String, // "start_immediately" | "steer_active" | "queue_after_active" | "answer"
    val targetRunId: String?,
    val modelSelectionJson: String?,
    val status: String = "pending", // pending, sending, confirming, queued, failed, refused, rejected
    val error: String? = null,
    val createdAt: Long = System.currentTimeMillis(),
    @field:TypeConverters(AnswerConverter::class) val answer: QueuedAnswer? = null,
    /** The open question this message replaces. The server closes it unanswered. */
    val insteadOfAnswering: String? = null,
)

@Serializable
data class QueuedAnswer(
    val requestId: String,
    val observedSequence: Long,
    val questions: List<UserQuestion>,
    val answers: JsonObject,
    val messageMode: Boolean,
)

class AnswerConverter {
    @TypeConverter fun encode(value: QueuedAnswer): String = Json.encodeToString(value)
    @TypeConverter fun decode(value: String): QueuedAnswer = Json.decodeFromString(value)
}
