package codes.t3.android

import android.app.Application
import codes.t3.android.sync.SyncWorker
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.sync.T3SyncService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

class T3Application : Application() {
    lateinit var syncManager: T3SyncManager
        private set

    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onCreate() {
        super.onCreate()
        // Start local-first Room + sync engine immediately, before the first Activity frame.
        syncManager = T3SyncManager(this)
        syncManager.start()

        appScope.launch {
            combine(
                syncManager.preferences.flow,
                syncManager.db.environments().observeAll(),
            ) { prefs, envs ->
                prefs.alwaysOnSyncEnabled to envs.any { it.enabled }
            }.collect { (alwaysOn, hasEnvs) ->
                if (hasEnvs && alwaysOn) {
                    SyncWorker.cancel(this@T3Application)
                    T3SyncService.start(this@T3Application)
                } else {
                    T3SyncService.stop(this@T3Application)
                    if (hasEnvs) {
                        SyncWorker.schedule(this@T3Application)
                    } else {
                        SyncWorker.cancel(this@T3Application)
                    }
                }
            }
        }
    }
}
