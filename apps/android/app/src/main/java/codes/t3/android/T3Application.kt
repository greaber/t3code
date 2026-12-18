package codes.t3.android

import android.app.Application
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import codes.t3.android.sync.SyncWorker
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.sync.T3SyncService
import codes.t3.android.sync.activeEnvironmentIds
import codes.t3.android.ui.home.HomeThreads
import codes.t3.android.ui.home.watchThreadStops
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

class T3Application : Application() {
    lateinit var syncManager: T3SyncManager
        private set

    internal val home by lazy { HomeThreads(syncManager, appScope) }

    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onCreate() {
        super.onCreate()
        // Start local-first Room + sync engine immediately, before the first Activity frame.
        syncManager = T3SyncManager(this)
        syncManager.start()
        appScope.launch { watchThreadStops(syncManager, home.sidebar) }

        val foreground = ProcessLifecycleOwner.get().lifecycle.currentStateFlow
            .map { it.isAtLeast(Lifecycle.State.STARTED) }
            .distinctUntilChanged()
        appScope.launch {
            combine(
                syncManager.preferences.flow,
                syncManager.db.environments().observeEnabledIds().distinctUntilChanged(),
                foreground,
            ) { prefs, ids, visible ->
                val active = activeEnvironmentIds(ids, prefs.t3LinkConfigJson.isNotBlank())
                Triple(prefs.alwaysOnSyncEnabled, active.isNotEmpty(), visible)
            }.distinctUntilChanged().collect { (alwaysOn, hasEnvs, visible) ->
                // Keep periodic work registered even if Android denies or times out the service.
                if (hasEnvs) SyncWorker.schedule(this@T3Application) else SyncWorker.cancel(this@T3Application)
                if (!hasEnvs || !alwaysOn) {
                    T3SyncService.stop(this@T3Application)
                } else if (visible) {
                    T3SyncService.start(this@T3Application)
                }
            }
        }
    }
}
