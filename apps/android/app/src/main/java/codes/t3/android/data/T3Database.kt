package codes.t3.android.data

import android.content.Context
import androidx.room.AutoMigration
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.AutoMigrationSpec
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

class RefreshSidebar : AutoMigrationSpec {
    override fun onPostMigrate(db: SupportSQLiteDatabase) {
        // Replay alone would leave unchanged threads without the fields these versions add.
        db.execSQL("UPDATE environments SET lastShellSequence = NULL")
    }
}

class RefreshRecordingThreads : AutoMigrationSpec {
    override fun onPostMigrate(db: SupportSQLiteDatabase) {
        // An older client can sync past the transcript event without caching its text.
        db.execSQL(
            """
            UPDATE threads SET lastSyncedSequence = NULL
            WHERE EXISTS (
                SELECT 1 FROM thread_items i
                WHERE i.environmentId = threads.environmentId AND i.threadId = threads.threadId
                  AND i.type = 'user_message' AND i.title LIKE '%Audio · %'
            )
            """.trimIndent(),
        )
    }
}

@Database(
    entities = [
        TailnetEntity::class,
        EnvironmentEntity::class,
        ProjectEntity::class,
        ThreadEntity::class,
        ThreadItemEntity::class,
        PendingRequestEntity::class,
        OutboxEntity::class,
    ],
    version = 16,
    autoMigrations = [
        AutoMigration(from = 9, to = 10, spec = RefreshSidebar::class),
        AutoMigration(from = 10, to = 11, spec = RefreshSidebar::class),
        AutoMigration(from = 11, to = 12),
        AutoMigration(from = 12, to = 13, spec = RefreshRecordingThreads::class),
        AutoMigration(from = 13, to = 14),
        AutoMigration(from = 14, to = 15, spec = RefreshSidebar::class),
        AutoMigration(from = 15, to = 16, spec = RefreshSidebar::class),
    ],
    exportSchema = true,
)
abstract class T3Database : RoomDatabase() {
    abstract fun tailnets(): TailnetDao
    abstract fun environments(): EnvironmentDao
    abstract fun projects(): ProjectDao
    abstract fun threads(): ThreadDao
    abstract fun threadItems(): ThreadItemDao
    abstract fun pendingRequests(): PendingRequestDao
    abstract fun outbox(): OutboxDao

    companion object {
        @Volatile
        private var instance: T3Database? = null

        private val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE environments ADD COLUMN tailnetId TEXT")
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `tailnets` (
                        `id` TEXT NOT NULL,
                        `label` TEXT NOT NULL,
                        `hostname` TEXT NOT NULL,
                        `enabled` INTEGER NOT NULL,
                        `tailnetName` TEXT,
                        `magicDnsSuffix` TEXT,
                        `selfIp` TEXT,
                        `createdAt` INTEGER NOT NULL,
                        PRIMARY KEY(`id`)
                    )
                    """.trimIndent(),
                )
            }
        }

        private val MIGRATION_3_4 = object : Migration(3, 4) {
            override fun migrate(db: SupportSQLiteDatabase) {
                // A fresh shell reclassifies forks that were cached as subagents.
                db.execSQL("UPDATE environments SET lastShellSequence = NULL")
            }
        }

        private val MIGRATION_4_5 = object : Migration(4, 5) {
            override fun migrate(db: SupportSQLiteDatabase) {
                // Older clients saved enrichment cursors before applying replay. Repair once
                // with a fresh list, keeping cached conversations available while offline.
                db.execSQL("UPDATE environments SET lastShellSequence = NULL")
            }
        }

        private val MIGRATION_5_6 = object : Migration(5, 6) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE threads ADD COLUMN historyCursor TEXT")
            }
        }

        private val MIGRATION_6_7 = object : Migration(6, 7) {
            override fun migrate(db: SupportSQLiteDatabase) {
                // Refresh on next sync. Old rows lack message IDs or sender attribution and
                // can truncate direct messages. Keep the offline copy until a snapshot arrives.
                db.execSQL(
                    """
                    UPDATE threads SET lastSyncedSequence = NULL
                    WHERE EXISTS (
                        SELECT 1 FROM thread_items i
                        WHERE i.environmentId = threads.environmentId AND i.threadId = threads.threadId
                          AND (i.type IN ('user_message', 'assistant_message', 'notification', 'user_input_request', 'subagent')
                               OR (i.type = 'dynamic_tool' AND (i.title LIKE '%send_to_user%' OR i.title = 'execute')))
                    ) OR EXISTS (
                        SELECT 1 FROM pending_requests r
                        WHERE r.environmentId = threads.environmentId AND r.threadId = threads.threadId
                          AND r.kind = 'user_input' AND r.status = 'pending'
                    )
                    """.trimIndent(),
                )
            }
        }

        internal val MIGRATION_7_8 = object : Migration(7, 8) {
            override fun migrate(db: SupportSQLiteDatabase) {
                // Older builds treated a mesh queue receipt as a confirmed answer or dismissal.
                // Keep the offline copy closed until the server supplies the actual request state.
                db.execSQL(
                    """
                    UPDATE pending_requests SET status = 'unverified'
                    WHERE status = 'resolved' AND kind = 'user_input'
                      AND environmentId IN (SELECT id FROM environments WHERE baseUrl LIKE 't3link://%')
                    """.trimIndent(),
                )
            }
        }

        internal val MIGRATION_8_9 = object : Migration(8, 9) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE pending_requests ADD COLUMN observedSequence INTEGER NOT NULL DEFAULT 0")
            }
        }

        fun get(context: Context): T3Database =
            instance ?: synchronized(this) {
                instance ?: Room.databaseBuilder(
                    context.applicationContext,
                    T3Database::class.java,
                    "t3_local_mirror.sqlite",
                )
                    .setJournalMode(JournalMode.WRITE_AHEAD_LOGGING)
                    .addMigrations(
                        MIGRATION_2_3, MIGRATION_3_4, MIGRATION_4_5, MIGRATION_5_6, MIGRATION_6_7,
                        MIGRATION_7_8, MIGRATION_8_9,
                    )
                    .fallbackToDestructiveMigration()
                    .build()
                    .also { instance = it }
            }
    }
}
