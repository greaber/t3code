package codes.t3.android.data

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import kotlinx.coroutines.flow.Flow

data class ShellCursorRow(
    val threadId: String,
    val lastSyncedSequence: Long?,
    val historyCursor: String?,
    val archivedAt: Long?,
    val isSubagent: Boolean,
    val status: String,
    val hasPendingRequest: Boolean,
    val pendingRequestKind: String?,
    val pendingRequestId: String?,
)

data class RequestBadgeRow(
    val archivedAt: Long?,
    val hasPendingRequest: Boolean,
    val pendingRequestKind: String?,
    val pendingRequestId: String?,
    val detailId: String?,
)

data class ThreadCursorRow(
    val threadId: String,
    val lastSyncedSequence: Long?,
    val updatedAt: Long,
)

data class EnvironmentSummary(
    val id: String,
    val label: String,
    val connectionState: String,
)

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
        WHERE id = :id
        """,
    )
    suspend fun updateMetadata(
        id: String,
        tailnetName: String?,
        magicDnsSuffix: String?,
        selfIp: String?,
    )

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

    @Query("SELECT * FROM environments WHERE enabled = 1 ORDER BY createdAt ASC")
    suspend fun getEnabled(): List<EnvironmentEntity>

    @Query("SELECT * FROM environments WHERE id = :id")
    suspend fun getById(id: String): EnvironmentEntity?

    @Query("SELECT id, label, connectionState FROM environments ORDER BY createdAt ASC")
    fun observeSummaries(): Flow<List<EnvironmentSummary>>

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

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(project: ProjectEntity)

    @Query("DELETE FROM projects WHERE environmentId = :envId AND projectId = :projectId")
    suspend fun delete(envId: String, projectId: String)

    @Query("DELETE FROM projects WHERE environmentId = :envId")
    suspend fun deleteByEnvironment(envId: String)
}

private const val SHELL_CURSORS = """
    SELECT threadId, lastSyncedSequence, historyCursor, archivedAt, isSubagent, status,
           hasPendingRequest, pendingRequestKind, pendingRequestId
    FROM threads WHERE environmentId = :envId
"""

@Dao
interface ThreadDao {
    @Query(
        """
        SELECT t.environmentId, t.threadId, projectId, title, status, branch, latestVisibleMessageText,
               (hasPendingRequest OR p.kind IS NOT NULL) AS hasPendingRequest,
               COALESCE(p.kind, pendingRequestKind) AS pendingRequestKind,
               hasActionablePlan, pinnedAt, archivedAt, settledOverride, linkedPrNumber, isSubagent, updatedAt
        FROM threads t LEFT JOIN (
            SELECT environmentId, threadId,
                   CASE WHEN MAX(kind = 'user_input') THEN 'user_input' ELSE MIN(kind) END AS kind
            FROM pending_requests WHERE status = 'pending' GROUP BY environmentId, threadId
        ) p ON p.environmentId = t.environmentId AND p.threadId = t.threadId
        ORDER BY pinnedAt DESC, updatedAt DESC
        """,
    )
    fun observeList(): Flow<List<ThreadListRow>>

    @Query(
        """
        SELECT threadId FROM threads WHERE environmentId = :envId AND hasPendingRequest
        UNION SELECT threadId FROM pending_requests WHERE environmentId = :envId AND status = 'pending'
        """,
    )
    suspend fun getBadgedThreadIds(envId: String): List<String>

    @Query(
        """
        SELECT t.archivedAt, t.hasPendingRequest, t.pendingRequestKind, t.pendingRequestId,
               r.requestId AS detailId
        FROM threads t LEFT JOIN pending_requests r
          ON r.environmentId = t.environmentId AND r.threadId = t.threadId AND r.status = 'pending'
        WHERE t.environmentId = :envId AND t.threadId = :threadId
          AND (t.hasPendingRequest OR r.requestId IS NOT NULL)
        ORDER BY r.requestId
        """,
    )
    suspend fun getRequestBadges(envId: String, threadId: String): List<RequestBadgeRow>

    @Query(
        """
        UPDATE threads SET hasPendingRequest = :pending, pendingRequestKind = :kind,
                           pendingRequestId = :id, archivedAt = :archivedAt
        WHERE environmentId = :envId AND threadId = :threadId
        """,
    )
    suspend fun updateRequestSummary(
        envId: String, threadId: String, pending: Boolean, kind: String?, id: String?, archivedAt: Long?,
    )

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

    @Query(SHELL_CURSORS)
    suspend fun getShellCursors(envId: String): List<ShellCursorRow>

    @Query("$SHELL_CURSORS AND threadId = :threadId")
    suspend fun getShellCursor(envId: String, threadId: String): ShellCursorRow?

    @Query(
        """
        DELETE FROM threads WHERE environmentId = :envId AND threadId IN (:ids)
          AND NOT hasPendingRequest AND NOT EXISTS (
            SELECT 1 FROM pending_requests r WHERE r.environmentId = :envId
              AND r.threadId = threads.threadId AND r.status = 'pending'
          )
        """,
    )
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
        WHERE environmentId = :envId AND threadId = :threadId AND requestId = :requestId
        LIMIT 1
        """,
    )
    suspend fun getById(envId: String, threadId: String, requestId: String): PendingRequestEntity?

    @Query(
        """
        SELECT status FROM pending_requests
        WHERE environmentId = :envId AND threadId = :threadId AND requestId = :requestId
        """,
    )
    suspend fun getStatus(envId: String, threadId: String, requestId: String): String?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(requests: List<PendingRequestEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(request: PendingRequestEntity)

    @Query("DELETE FROM pending_requests WHERE environmentId = :envId AND threadId = :threadId")
    suspend fun deleteByThread(envId: String, threadId: String)

    @Query("DELETE FROM pending_requests WHERE environmentId = :envId")
    suspend fun deleteByEnvironment(envId: String)

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertMissing(requests: List<PendingRequestEntity>)

    @Query(
        """
        DELETE FROM pending_requests
        WHERE environmentId = :envId AND threadId = :threadId AND requestId = :requestId AND status = 'pending'
        """,
    )
    suspend fun deletePending(envId: String, threadId: String, requestId: String)
}

@Dao
interface OutboxDao {
    @Query(
        """
        SELECT * FROM outbox_messages
        WHERE environmentId = :envId AND threadId = :threadId
        ORDER BY createdAt ASC
        """,
    )
    fun observeForThread(envId: String, threadId: String): Flow<List<OutboxEntity>>

    @Query("SELECT * FROM outbox_messages WHERE environmentId = :envId AND status = 'pending' ORDER BY createdAt ASC")
    suspend fun getPendingForEnvironment(envId: String): List<OutboxEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entry: OutboxEntity)

    @Query("UPDATE outbox_messages SET status = :status, error = :error WHERE commandId = :commandId")
    suspend fun updateStatus(commandId: String, status: String, error: String?)

    @Query("DELETE FROM outbox_messages WHERE commandId = :commandId")
    suspend fun delete(commandId: String)

    @Query("DELETE FROM outbox_messages WHERE environmentId = :envId")
    suspend fun deleteByEnvironment(envId: String)
}
