package codes.t3.android.sync

import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import codes.t3.android.T3Application
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Lightweight Foreground Service that keeps T3SyncManager's WebSocket sessions alive 24/7
 * with a silent IMPORTANCE_MIN notification so conversations are always 0ms up-to-date.
 */
class T3SyncService : Service() {
    companion object {
        fun start(context: Context) {
            val intent = Intent(context, T3SyncService::class.java)
            runCatching { ContextCompat.startForegroundService(context, intent) }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, T3SyncService::class.java))
        }
    }

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    override fun onCreate() {
        super.onCreate()
        val app = application as T3Application
        val manager = app.syncManager
        manager.start()

        val initialNotification = manager.notifier.buildForegroundNotification(0, 0)
        val startedFg = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    T3Notifier.FOREGROUND_NOTIFICATION_ID,
                    initialNotification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
            } else {
                startForeground(T3Notifier.FOREGROUND_NOTIFICATION_ID, initialNotification)
            }
        }.isSuccess
        if (!startedFg) {
            stopSelf()
            return
        }

        val notifManager = getSystemService(NotificationManager::class.java)
        serviceScope.launch {
            manager.connectionSummary.collect { (connected, total) ->
                notifManager?.notify(
                    T3Notifier.FOREGROUND_NOTIFICATION_ID,
                    manager.notifier.buildForegroundNotification(connected, total),
                )
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        (application as T3Application).syncManager.wakeAll()
        return START_STICKY
    }

    override fun onDestroy() {
        serviceScope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}

/**
 * Periodic WorkManager fallback used when "Always-on background sync" is toggled off.
 */
class SyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
    companion object {
        private const val WORK_NAME = "t3_periodic_delta_sync"

        fun schedule(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val request = PeriodicWorkRequestBuilder<SyncWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                request,
            )
        }

        fun cancel(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(WORK_NAME)
        }
    }

    override suspend fun doWork(): Result {
        val app = applicationContext as? T3Application ?: return Result.success()
        app.syncManager.start()
        app.syncManager.wakeAll()
        // Allow brief window for prioritized batch catch-up to land in Room.
        delay(4_000L)
        return Result.success()
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val app = context.applicationContext as? T3Application ?: return
        val pendingResult = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val prefs = app.syncManager.preferences.current()
                if (prefs.alwaysOnSyncEnabled && app.syncManager.db.environments().getEnabled().isNotEmpty()) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                        SyncWorker.schedule(context)
                    } else {
                        T3SyncService.start(context)
                    }
                }
            } finally {
                pendingResult.finish()
            }
        }
    }
}

class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val envId = intent.getStringExtra(T3Notifier.EXTRA_ENV_ID) ?: return
        val threadId = intent.getStringExtra(T3Notifier.EXTRA_THREAD_ID) ?: return
        val requestId = intent.getStringExtra(T3Notifier.EXTRA_REQUEST_ID) ?: return
        val decision = intent.getStringExtra(T3Notifier.EXTRA_DECISION) ?: return
        val notifId = intent.getIntExtra(T3Notifier.EXTRA_NOTIFICATION_ID, 0)

        val app = context.applicationContext as? T3Application ?: return
        val pendingResult = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                app.syncManager.start()
                app.syncManager.respondApproval(envId, threadId, requestId, decision)
                if (notifId != 0) {
                    app.syncManager.notifier.cancelNotification(notifId)
                }
            } catch (_: Throwable) {
                // User can still tap into the thread if offline.
            } finally {
                pendingResult.finish()
            }
        }
    }
}
