package codes.t3.android.sync

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.os.bundleOf
import codes.t3.android.MainActivity
import codes.t3.android.R
import codes.t3.android.data.T3Database

internal suspend fun T3Database.threadContext(envId: String, projectId: String): String =
    listOfNotNull(environments().getById(envId)?.label, projects().getById(envId, projectId)?.title)
        .filter { it.isNotBlank() }.joinToString(" · ")

private fun requestTagPrefix(envId: String, threadId: String) =
    "req:${envId.length}:$envId:${threadId.length}:$threadId:"

internal fun requestTag(envId: String, threadId: String, requestId: String) =
    requestTagPrefix(envId, threadId) + requestId

class T3Notifier(private val context: Context) {
    companion object {
        const val CHANNEL_SYNC = "t3_sync_service"
        const val CHANNEL_ALERTS = "t3_agent_alerts"
        const val FOREGROUND_NOTIFICATION_ID = 73001
        const val EXTRA_ENV_ID = "t3_env_id"
        const val EXTRA_THREAD_ID = "t3_thread_id"
        private const val EXTRA_REQUEST_ID = "t3_request_id"
    }

    init {
        ensureChannels()
    }

    fun ensureChannels() {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val syncChannel = NotificationChannel(
            CHANNEL_SYNC,
            "Background Sync",
            NotificationManager.IMPORTANCE_MIN,
        ).apply {
            description = "Shows the background connection to your T3 Code servers"
            setShowBadge(false)
        }
        val alertsChannel = NotificationChannel(
            CHANNEL_ALERTS,
            "Agent Activity & Approvals",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "Alerts when a thread needs your input or has finished working"
        }
        manager.createNotificationChannel(syncChannel)
        manager.createNotificationChannel(alertsChannel)
    }

    fun buildForegroundNotification(connectedCount: Int, totalCount: Int): Notification {
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingOpen = PendingIntent.getActivity(
            context,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val statusText = when {
            totalCount == 0 -> "No servers configured"
            connectedCount == totalCount -> "Connected to $connectedCount server${if (connectedCount == 1) "" else "s"}"
            connectedCount > 0 -> "$connectedCount/$totalCount servers connected"
            else -> "Waiting for network…"
        }
        return NotificationCompat.Builder(context, CHANNEL_SYNC)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle("T3 Code Sync")
            .setContentText(statusText)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setContentIntent(pendingOpen)
            .build()
    }

    private fun threadTag(envId: String, threadId: String) = "thread:${envId.length}:$envId:$threadId"

    fun cancelThreadUpdate(envId: String, threadId: String) {
        val tag = threadTag(envId, threadId)
        NotificationManagerCompat.from(context).cancel(tag, tag.hashCode())
    }

    fun notifyThreadUpdate(
        envId: String,
        threadId: String,
        threadTitle: String,
        reason: String,
        contextLabel: String,
    ) {
        if (!canPostNotifications()) return
        val tag = threadTag(envId, threadId)
        val notificationId = tag.hashCode()
        val openPending = threadPendingIntent(envId, threadId, notificationId, tag)
        val title = threadTitle.ifBlank { threadId }
        val builder = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(title)
            .setContentText(reason.substringBefore('\n'))
            .setStyle(NotificationCompat.BigTextStyle().bigText(
                listOf(title, contextLabel, reason).filter(String::isNotBlank).joinToString("\n")
            ))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(openPending)
        postAlert(notificationId, builder.build(), tag)
    }

    fun cancelPendingRequest(envId: String, threadId: String, requestId: String) {
        val tag = requestTag(envId, threadId, requestId)
        NotificationManagerCompat.from(context).cancel(tag, tag.hashCode())
    }

    fun activeRequests(envId: String): Set<Pair<String, String>> {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return emptySet()
        val active = try {
            manager.activeNotifications
        } catch (_: SecurityException) {
            return emptySet()
        }
        return active.mapNotNullTo(mutableSetOf()) { entry ->
            val extras = entry.notification.extras
            if (extras.getString(EXTRA_ENV_ID) != envId) return@mapNotNullTo null
            val tid = extras.getString(EXTRA_THREAD_ID) ?: return@mapNotNullTo null
            val rid = extras.getString(EXTRA_REQUEST_ID) ?: return@mapNotNullTo null
            if (entry.tag == requestTag(envId, tid, rid)) tid to rid else null
        }
    }

    fun notifyPendingRequest(
        envId: String,
        threadId: String,
        requestId: String,
        threadTitle: String,
        kind: String,
        contextLabel: String,
    ) {
        if (!canPostNotifications()) return
        val tag = requestTag(envId, threadId, requestId)
        val notificationId = tag.hashCode()
        val openPending = threadPendingIntent(envId, threadId, notificationId, tag)
        val header = when (kind) {
            "user_input" -> "Question · $threadTitle"
            "user_only" -> "Needs input · $threadTitle"
            else -> "Approval · $threadTitle"
        }
        val body = when (kind) {
            "user_input" -> "Answer the agent’s question"
            "user_only" -> "Review a private request"
            else -> "Review the agent’s request for approval"
        }

        val builder = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(header)
            .addExtras(bundleOf(EXTRA_ENV_ID to envId, EXTRA_THREAD_ID to threadId, EXTRA_REQUEST_ID to requestId))
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(
                listOf(threadTitle, contextLabel, body).filter(String::isNotBlank).joinToString("\n")
            ))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(openPending)

        postAlert(notificationId, builder.build(), tag)
    }

    private fun postAlert(notificationId: Int, notification: Notification, tag: String? = null) {
        try {
            NotificationManagerCompat.from(context).notify(tag, notificationId, notification)
        } catch (_: SecurityException) {
            // Permission can be revoked after the check. Keep processing server updates.
        }
    }

    private fun threadPendingIntent(envId: String, threadId: String, requestCode: Int, tag: String? = null): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            identifier = tag
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_ENV_ID, envId)
            putExtra(EXTRA_THREAD_ID, threadId)
        }
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun canPostNotifications(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }
}
