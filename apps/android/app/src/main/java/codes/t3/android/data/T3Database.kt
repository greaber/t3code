package codes.t3.android.data

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase

@Database(
    entities = [
        EnvironmentEntity::class,
        ProjectEntity::class,
        ThreadEntity::class,
        ThreadItemEntity::class,
        PendingRequestEntity::class,
        OutboxEntity::class,
    ],
    version = 2,
    exportSchema = true,
)
abstract class T3Database : RoomDatabase() {
    abstract fun environments(): EnvironmentDao
    abstract fun projects(): ProjectDao
    abstract fun threads(): ThreadDao
    abstract fun threadItems(): ThreadItemDao
    abstract fun pendingRequests(): PendingRequestDao
    abstract fun outbox(): OutboxDao

    companion object {
        @Volatile
        private var instance: T3Database? = null

        fun get(context: Context): T3Database =
            instance ?: synchronized(this) {
                instance ?: Room.databaseBuilder(
                    context.applicationContext,
                    T3Database::class.java,
                    "t3_local_mirror.sqlite",
                )
                    .setJournalMode(JournalMode.WRITE_AHEAD_LOGGING)
                    .fallbackToDestructiveMigration()
                    .build()
                    .also { instance = it }
            }
    }
}
