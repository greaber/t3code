package codes.t3.android.data

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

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
    version = 3,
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

        fun get(context: Context): T3Database =
            instance ?: synchronized(this) {
                instance ?: Room.databaseBuilder(
                    context.applicationContext,
                    T3Database::class.java,
                    "t3_local_mirror.sqlite",
                )
                    .setJournalMode(JournalMode.WRITE_AHEAD_LOGGING)
                    .addMigrations(MIGRATION_2_3)
                    .fallbackToDestructiveMigration()
                    .build()
                    .also { instance = it }
            }
    }
}
