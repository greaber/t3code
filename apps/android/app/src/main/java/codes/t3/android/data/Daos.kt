package codes.t3.android.data

import androidx.room.Dao
import androidx.room.Embedded
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import java.net.URI
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map

data class ShellCursorRow(
    val threadId: String,
    val lastSyncedSequence: Long?,
    val historyCursor: String?,
    val archivedAt: Long?,
    val isSubagent: Boolean,
    val hasPendingRequest: Boolean,
)

data class ThreadCursorRow(
    val threadId: String,
    val lastSyncedSequence: Long?,
    val updatedAt: Long,
)

data class RequestObservation(val requestId: String, val status: String, val observedSequence: Long)

data class EnvironmentSummary(
    val id: String,
    val label: String,
    val connectionState: String,
    val baseUrl: String = "",
)

internal fun List<EnvironmentSummary>.distinguishServers(): List<EnvironmentSummary> {
    val counts = groupingBy { it.label }.eachCount()
    val labeled = map { row ->
        if (counts[row.label] == 1) return@map row
        val origin = runCatching { URI(row.baseUrl) }.getOrNull()
        val host = origin?.host ?: return@map row
        val endpoint = if (origin.port < 0) host else "$host:${origin.port}"
        row.copy(label = if (row.label == host) endpoint else "${row.label} · $endpoint")
    }
    val repeated = labeled.groupingBy { it.label }.eachCount()
    return labeled.mapIndexed { index, row ->
        if (repeated[row.label] == 1) row else row.copy(label = "${row.label} (${index + 1})")
    }
}

data class ThreadListRow(
    val environmentId: String,
    val threadId: String,
    val projectId: String,
    val title: String,
    val status: String,
    val branch: String?,
    val latestVisibleMessageText: String?,
    val hasPendingRequest: Boolean,
    val pendingRequestKind: String?,
    val hasActionablePlan: Boolean,
    val pinnedAt: Long?,
    val archivedAt: Long?,
    val settledOverride: String?,
    val linkedPrNumber: Int?,
    val isSubagent: Boolean,
    val updatedAt: Long,
    val createdAt: Long = 0,
    val settledAt: Long? = null,
    val lastVisitedAt: Long? = null,
    val interactionMode: String = "default",
    @Embedded val sidebar: SidebarInfo = SidebarInfo(),
)

@Dao
interface TailnetDao {
    @Query("SELECT * FROM tailnets ORDER BY createdAt ASC")
    fun observeAll(): Flow<List<TailnetEntity>>

    @Query("SELECT * FROM tailnets ORDER BY createdAt ASC")
    suspend fun getAll(): List<TailnetEntity>

    @Query("SELECT * FROM tailnets WHERE id = :id")
    suspend fun getById(id: String): TailnetEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entity: TailnetEntity)

    @Query(
        """
        UPDATE tailnets
        SET tailnetName = COALESCE(:tailnetName, tailnetName),
            magicDnsSuffix = COALESCE(:magicDnsSuffix, magicDnsSuffix),
            selfIp = COALESCE(:selfIp, selfIp),
            label = CASE WHEN label = 'Tailnet' AND :tailnetName IS NOT NULL THEN :tailnetName ELSE label END
        WHERE id = :id AND (
            (:tailnetName IS NOT NULL AND tailnetName IS NOT :tailnetName) OR
            (:magicDnsSuffix IS NOT NULL AND magicDnsSuffix IS NOT :magicDnsSuffix) OR
            (:selfIp IS NOT NULL AND selfIp IS NOT :selfIp) OR
            (label = 'Tailnet' AND :tailnetName IS NOT NULL AND label IS NOT :tailnetName)
        )
        """,
    )
    suspend fun updateMetadata(
        id: String,
        tailnetName: String?,
        magicDnsSuffix: String?,
        selfIp: String?,
    ): Int

    @Query("DELETE FROM tailnets WHERE id = :id")
    suspend fun deleteById(id: String)
}

@Dao
interface EnvironmentDao {
    @Query("SELECT * FROM environments ORDER BY createdAt ASC")
    fun observeAll(): Flow<List<EnvironmentEntity>>

    @Query("SELECT id FROM environments WHERE enabled = 1 ORDER BY createdAt ASC")
    fun observeEnabledIds(): Flow<List<String>>

    @Query("SELECT id FROM environments WHERE enabled = 1 ORDER BY createdAt ASC")
    suspend fun getEnabledIds(): List<String>

    @Query(
        """
        UPDATE environments SET connectionState = 'offline', lastError = NULL
        WHERE id IN (:ids) AND (connectionState != 'offline' OR lastError IS NOT NULL)
        """,
    )
    suspend fun markOffline(ids: List<String>)

    @Query("SELECT * FROM environments WHERE id = :id")
    suspend fun getById(id: String): EnvironmentEntity?

    @Query("SELECT id, label, connectionState, baseUrl FROM environments ORDER BY createdAt, id")
    fun observeServerRows(): Flow<List<EnvironmentSummary>>

    fun observeSummaries(): Flow<List<EnvironmentSummary>> = observeServerRows().map { it.distinguishServers() }

    @Query("SELECT providersJson FROM environments WHERE id = :id")
    fun observeProvidersJson(id: String): Flow<String?>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entity: EnvironmentEntity)

    @Query(
        """
        UPDATE environments
        SET connectionState = :state,
            lastError = :error,
            lastConnectedAt = COALESCE(:connectedAt, lastConnectedAt)
        WHERE id = :id
        """,
    )
    suspend fun updateConnectionState(
        id: String,
        state: String,
        error: String?,
        connectedAt: Long? = null,
    )

    @Query("UPDATE environments SET lastShellSequence = :sequence WHERE id = :id AND lastShellSequence IS NOT :sequence")
    suspend fun updateShellSequence(id: String, sequence: Long?)

    @Query("UPDATE environments SET providersJson = :providersJson WHERE id = :id AND providersJson IS NOT :providersJson")
    suspend fun updateProvidersJson(id: String, providersJson: String)

    @Query("UPDATE environments SET supportsBatchSync = :supported WHERE id = :id")
    suspend fun updateSupportsBatchSync(id: String, supported: Boolean)

    @Query("UPDATE environments SET tailnetId = :tailnetId WHERE id = :id")
    suspend fun updateTailnetId(id: String, tailnetId: String?)

    @Query("DELETE FROM environments WHERE id = :id")
    suspend fun deleteById(id: String)
}

@Dao
interface ProjectDao {
    @Query("SELECT * FROM projects ORDER BY pinnedAt DESC, title ASC")
    fun observeAll(): Flow<List<ProjectEntity>>

    @Query("SELECT * FROM projects WHERE environmentId = :envId AND projectId = :projectId")
    suspend fun getById(envId: String, projectId: String): ProjectEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(projects: List<ProjectEntity>)

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertMissing(projects: List<ProjectEntity>)

    @Transaction
    suspend fun applyShellProjects(
        envId: String,
        projects: List<ProjectEntity>,
        archiveOnly: Boolean,
        cached: Boolean,
    ) {
        if (cached) {
            insertMissing(projects)
        } else {
            if (!archiveOnly) deleteByEnvironment(envId)
            upsertAll(projects)
        }
    }

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(project: ProjectEntity)

    @Query("DELETE FROM projects WHERE environmentId = :envId AND projectId = :projectId")
    suspend fun delete(envId: String, projectId: String)

    @Query("DELETE FROM projects WHERE environmentId = :envId")
    suspend fun deleteByEnvironment(envId: String)
}

@Dao
interface ThreadDao {
    @Query(
        """
        SELECT environmentId, threadId, projectId, title, status, branch, latestVisibleMessageText,
               hasPendingRequest, pendingRequestKind, hasActionablePlan, pinnedAt, archivedAt,
               settledOverride, linkedPrNumber, isSubagent, updatedAt, createdAt, settledAt, lastVisitedAt,
               interactionMode, pinOrderKey, activeOrderKey, unsettledAt, requestedAt, completedAt, sentAt, activityAt,
               snoozedAt, snoozedUntil, questionAt, questions, parentEnvironmentId, parentThreadId,
               continuedEnvironmentId, continuedThreadId, sidebarStatus, childRunLive, sideChat,
               hasGuestRequest, blockedOnThreadWait, hasError, quietStop, suggestionJson,
               inboxStatus, heldWork, answeredAt, lastOpenedAt
        FROM threads
        """,
    )
    fun observeList(): Flow<List<ThreadListRow>>

    @Query("SELECT * FROM threads WHERE environmentId = :envId AND threadId = :threadId")
    fun observeById(envId: String, threadId: String): Flow<ThreadEntity?>

    @Query("SELECT * FROM threads WHERE environmentId = :envId AND threadId = :threadId")
    suspend fun getById(envId: String, threadId: String): ThreadEntity?

    @Query(
        """
        SELECT threadId, lastSyncedSequence, updatedAt
        FROM threads
        WHERE environmentId = :envId AND archivedAt IS NULL AND isSubagent = 0
        ORDER BY hasPendingRequest DESC,
                 CASE WHEN status IN ('running', 'starting', 'preparing', 'waiting', 'queued') THEN 1 ELSE 0 END DESC,
                 updatedAt DESC
        LIMIT :limit
        """,
    )
    suspend fun getTopCursorsForSync(envId: String, limit: Int = 24): List<ThreadCursorRow>

    @Query(
        """
        SELECT * FROM threads
        WHERE title LIKE '%' || :query || '%'
           OR COALESCE(latestVisibleMessageText, '') LIKE '%' || :query || '%'
           OR COALESCE(branch, '') LIKE '%' || :query || '%'
           OR threadId LIKE '%' || :query || '%'
        ORDER BY updatedAt DESC
        LIMIT 50
        """,
    )
    suspend fun searchLocal(query: String): List<ThreadEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(threads: List<ThreadEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(thread: ThreadEntity)

    @Query(
        """
        UPDATE threads
        SET lastSyncedSequence = :sequence
        WHERE environmentId = :envId AND threadId = :threadId AND lastSyncedSequence IS NOT :sequence
        """,
    )
    suspend fun updateSyncedSequence(envId: String, threadId: String, sequence: Long)

    @Query(
        """
        UPDATE threads SET lastSyncedSequence = :sequence
        WHERE environmentId = :envId AND threadId = :threadId
          AND (lastSyncedSequence IS NULL OR lastSyncedSequence < :sequence)
        """,
    )
    suspend fun advanceSyncedSequence(envId: String, threadId: String, sequence: Long): Int

    @Query(
        """
        UPDATE threads
        SET status = COALESCE(:status, status),
            activeRunId = :activeRunId,
            title = COALESCE(:title, title)
        WHERE environmentId = :envId AND threadId = :threadId
        """,
    )
    suspend fun updateRuntimeMeta(
        envId: String,
        threadId: String,
        status: String?,
        activeRunId: String?,
        title: String?,
    )

    @Query("DELETE FROM threads WHERE environmentId = :envId AND threadId = :threadId")
    suspend fun delete(envId: String, threadId: String)

    @Query("UPDATE threads SET historyCursor = :cursor WHERE environmentId = :envId AND threadId = :threadId")
    suspend fun updateHistoryCursor(envId: String, threadId: String, cursor: String)

    @Query("SELECT threadId, lastSyncedSequence, historyCursor, archivedAt, isSubagent, hasPendingRequest FROM threads WHERE environmentId = :envId")
    suspend fun getShellCursors(envId: String): List<ShellCursorRow>

    @Query("""
        SELECT threadId FROM threads WHERE environmentId = :envId AND hasPendingRequest = 1
        UNION SELECT threadId FROM pending_requests WHERE environmentId = :envId AND status IN ('pending', 'unverified')
    """)
    suspend fun getBadgedThreadIds(envId: String): List<String>

    @Query("DELETE FROM threads WHERE environmentId = :envId AND threadId IN (:ids)")
    suspend fun removeShellRows(envId: String, ids: List<String>)

    @Query("DELETE FROM threads WHERE environmentId = :envId")
    suspend fun deleteByEnvironment(envId: String)
}

@Dao
interface ThreadItemDao {
    @Query(
        """
        SELECT * FROM thread_items
        WHERE environmentId = :envId AND threadId = :threadId
        ORDER BY ordinal ASC, createdAt ASC, itemId ASC
        """,
    )
    fun observeByThread(envId: String, threadId: String): Flow<List<ThreadItemEntity>>

    @Query("SELECT COALESCE(MAX(ordinal), -1) FROM thread_items WHERE environmentId = :envId AND threadId = :threadId")
    suspend fun getMaxOrdinal(envId: String, threadId: String): Int

    @Query("SELECT COALESCE(MIN(ordinal), 0) FROM thread_items WHERE environmentId = :envId AND threadId = :threadId")
    suspend fun getMinOrdinal(envId: String, threadId: String): Int

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(items: List<ThreadItemEntity>)

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertHistory(items: List<ThreadItemEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(item: ThreadItemEntity)

    @Query("SELECT * FROM thread_items WHERE environmentId = :envId AND threadId = :threadId AND itemId = :itemId")
    suspend fun getById(envId: String, threadId: String, itemId: String): ThreadItemEntity?

    @Query("SELECT EXISTS(SELECT 1 FROM thread_items WHERE environmentId = :envId AND threadId = :threadId AND status = 'queued')")
    suspend fun hasQueuedMessages(envId: String, threadId: String): Boolean

    @Query("DELETE FROM thread_items WHERE environmentId = :envId AND threadId = :threadId AND itemId = :itemId")
    suspend fun deleteItem(envId: String, threadId: String, itemId: String)

    @Query(
        """
        DELETE FROM thread_items
        WHERE environmentId = :envId AND threadId = :threadId AND itemId = :turnItemId AND type = 'reasoning'
        """,
    )
    suspend fun deletePromotedReasoning(envId: String, threadId: String, turnItemId: String)

    @Transaction
    suspend fun saveMessage(item: ThreadItemEntity, turnItemId: String?) {
        // Claude can promote a thinking block to an update under the same turn ID.
        if (turnItemId != null && item.type == "assistant_message" && turnItemId != item.itemId) {
            deletePromotedReasoning(item.environmentId, item.threadId, turnItemId)
        }
        val existing = getById(item.environmentId, item.threadId, item.itemId)
        val merged = item.mergeMessage(existing, isFallback = turnItemId == null)
        if (existing != merged) upsert(merged)
    }

    @Query("DELETE FROM thread_items WHERE environmentId = :envId AND threadId = :threadId")
    suspend fun deleteByThread(envId: String, threadId: String)

    @Query("DELETE FROM thread_items WHERE environmentId = :envId")
    suspend fun deleteByEnvironment(envId: String)

    @Transaction
    suspend fun replaceThreadItems(envId: String, threadId: String, items: List<ThreadItemEntity>) {
        deleteByThread(envId, threadId)
        if (items.isNotEmpty()) {
            upsertAll(items)
        }
    }
}

@Dao
interface PendingRequestDao {
    @Query("SELECT * FROM pending_requests WHERE status = 'pending' ORDER BY createdAt ASC")
    fun observeAllPending(): Flow<List<PendingRequestEntity>>

    @Query(
        """
        SELECT * FROM pending_requests
        WHERE environmentId = :envId AND threadId = :threadId AND status = 'pending'
        ORDER BY createdAt ASC
        """,
    )
    fun observePendingForThread(envId: String, threadId: String): Flow<List<PendingRequestEntity>>

    @Query(
        """
        SELECT * FROM pending_requests
        WHERE environmentId = :envId AND threadId = :threadId AND status = 'pending'
        ORDER BY kind = 'user_input', createdAt DESC, requestId DESC LIMIT 1
        """,
    )
    suspend fun firstPending(envId: String, threadId: String): PendingRequestEntity?

    @Query(
        """
        SELECT * FROM pending_requests
        WHERE environmentId = :envId AND threadId = :threadId AND requestId = :requestId
        LIMIT 1
        """,
    )
    suspend fun getById(envId: String, threadId: String, requestId: String): PendingRequestEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(requests: List<PendingRequestEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(request: PendingRequestEntity)

    @Query("DELETE FROM pending_requests WHERE environmentId = :envId AND threadId = :threadId")
    suspend fun deleteByThread(envId: String, threadId: String)

    @Query("DELETE FROM pending_requests WHERE environmentId = :envId")
    suspend fun deleteByEnvironment(envId: String)

    @Query("""
        SELECT DISTINCT threadId FROM pending_requests
        WHERE environmentId = :envId AND threadId IN (:threadIds) AND status = 'unverified'
    """)
    suspend fun unverifiedThreads(envId: String, threadIds: List<String>): List<String>

    @Query("""
        SELECT * FROM pending_requests WHERE environmentId = :envId AND threadId = :threadId
        AND status IN ('pending', 'unverified') ORDER BY requestId
    """)
    suspend fun openRequests(envId: String, threadId: String): List<PendingRequestEntity>

    @Query("""
        SELECT requestId, status, observedSequence FROM pending_requests
        WHERE environmentId = :envId AND threadId = :threadId AND observedSequence > :cursor
        AND status <> 'pending' ORDER BY requestId
    """)
    suspend fun decisionsAheadOfReplay(envId: String, threadId: String, cursor: Long): List<RequestObservation>

    @Query("""
        DELETE FROM pending_requests WHERE environmentId = :envId AND threadId = :threadId
        AND requestId = :id AND kind = 'user_only' AND status <> 'pending'
    """)
    suspend fun forgetRestoredCard(envId: String, threadId: String, id: String)

    // Drop older form contents, but retain the IDs and decisions to reject delayed replays.
    @Query("""
        UPDATE pending_requests SET title = '', prompt = NULL, reason = NULL, payloadJson = '{}'
        WHERE environmentId = :envId AND threadId = :threadId
        AND (title <> '' OR prompt IS NOT NULL OR reason IS NOT NULL OR payloadJson <> '{}')
        AND status NOT IN ('pending', 'unverified') AND requestId NOT IN (
            SELECT requestId FROM pending_requests WHERE environmentId = :envId AND threadId = :threadId
            AND status NOT IN ('pending', 'unverified') ORDER BY observedSequence DESC, createdAt DESC, requestId DESC LIMIT 32
        )
    """)
    suspend fun trimClosed(envId: String, threadId: String)
}

@Dao
interface OutboxDao {
    @Query(
        """
        SELECT * FROM outbox_messages
        WHERE environmentId = :envId AND threadId = :threadId
        ORDER BY rowid
        """,
    )
    fun observeForThread(envId: String, threadId: String): Flow<List<OutboxEntity>>

    @Query("SELECT * FROM outbox_messages WHERE environmentId = :envId AND threadId = :threadId AND answer IS NOT NULL")
    suspend fun getAnswers(envId: String, threadId: String): List<OutboxEntity>

    @Query("SELECT EXISTS(SELECT 1 FROM outbox_messages WHERE environmentId = :envId AND threadId = :threadId)")
    suspend fun hasEntries(envId: String, threadId: String): Boolean

    @Query(
        """
        SELECT * FROM outbox_messages WHERE environmentId = :envId
        AND status IN ('pending', 'confirming', 'queued') ORDER BY rowid
        """,
    )
    suspend fun getPendingForEnvironment(envId: String): List<OutboxEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entry: OutboxEntity)

    // Older versions also returned interrupted attempts to pending with an error.
    @Query(
        """
        UPDATE outbox_messages SET status = 'confirming'
        WHERE (:envId IS NULL OR environmentId = :envId)
        AND (status = 'sending' OR (status = 'pending' AND error IS NOT NULL))
        """,
    )
    suspend fun recoverInterrupted(envId: String?)

    @Query(
        """
        DELETE FROM outbox_messages WHERE environmentId = :envId AND EXISTS (
            SELECT 1 FROM thread_items i WHERE i.environmentId = :envId AND i.threadId = outbox_messages.threadId
            AND i.type = 'user_message' AND i.itemId = 'msg:' || outbox_messages.messageId
            AND (i.text != '' OR i.title IS NOT NULL)
        )
        """,
    )
    suspend fun deleteConfirmed(envId: String)

    @Query(
        """
        DELETE FROM outbox_messages
        WHERE environmentId = :envId AND threadId = :threadId AND messageId IN (:messageIds)
        """,
    )
    suspend fun acknowledge(envId: String, threadId: String, messageIds: List<String>): Int

    @Query(
        """
        UPDATE outbox_messages SET status = 'sending' WHERE commandId = :commandId
        AND status = :status AND status IN ('pending', 'confirming', 'queued')
        """,
    )
    suspend fun claim(commandId: String, status: String): Int

    @Query(
        """
        UPDATE outbox_messages SET status = :status, error = :error
        WHERE commandId = :commandId AND status = 'sending'
        """,
    )
    suspend fun finishAttempt(commandId: String, status: String, error: String?)

    @Query("DELETE FROM outbox_messages WHERE commandId = :commandId AND status = 'sending'")
    suspend fun deleteSent(commandId: String): Int

    @Query(
        """
        DELETE FROM outbox_messages WHERE commandId = :commandId AND status = :status
        AND ((status = 'pending' AND error IS NULL) OR status IN ('rejected', 'refused', 'failed'))
        """,
    )
    suspend fun discard(commandId: String, status: String): Int

    @Query(
        """
        DELETE FROM outbox_messages WHERE commandId = :commandId AND status = :status
        AND status IN ('confirming', 'queued')
        """,
    )
    suspend fun stopRetrying(commandId: String, status: String): Int

    @Query("DELETE FROM outbox_messages WHERE environmentId = :envId")
    suspend fun deleteByEnvironment(envId: String)
}
