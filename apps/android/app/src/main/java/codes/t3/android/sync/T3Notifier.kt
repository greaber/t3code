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
import codes.t3.android.MainActivity
import codes.t3.android.R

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
        const val EXTRA_REQUEST_ID = "t3_request_id"
        const val EXTRA_DECISION = "t3_decision"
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
            description = "Alerts when an agent finishes a run or needs your approval"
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

    fun notifyAgentCompleted(
        envId: String,
        threadId: String,
        threadTitle: String,
        preview: String?,
    ) {
        if (!canPostNotifications()) return
        val notificationId = ("done:$envId:$threadId").hashCode()
        val openPending = threadPendingIntent(envId, threadId, notificationId)
        val builder = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(threadTitle.ifBlank { "Agent finished" })
            .setContentText(preview?.take(160)?.ifBlank { "Turn completed" } ?: "Turn completed")
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(openPending)
        postAlert(notificationId, builder.build())
    }

    fun notifyPendingRequest(
        envId: String,
        threadId: String,
        requestId: String,
        threadTitle: String,
        kind: String,
        prompt: String?,
    ) {
        if (!canPostNotifications()) return
        val tag = requestTag(envId, threadId, requestId)
        val notificationId = tag.hashCode()
        val openPending = threadPendingIntent(envId, threadId, notificationId)
        val header = if (kind == "user_input") "Question · $threadTitle" else "Approval · $threadTitle"
        val body = prompt?.take(180)?.ifBlank { "Agent is waiting for your input" }
            ?: "Agent is waiting for your input"

        val builder = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(header)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(openPending)

        if (kind == "approval") {
            builder.addAction(
                0,
                "Approve",
                approvalActionPendingIntent(envId, threadId, requestId, "accept", notificationId),
            )
            builder.addAction(
                0,
                "Deny",
                approvalActionPendingIntent(envId, threadId, requestId, "decline", notificationId),
            )
        }

        postAlert(notificationId, builder.build(), tag)
    }

    private fun postAlert(notificationId: Int, notification: Notification, tag: String? = null) {
        try {
            NotificationManagerCompat.from(context).notify(tag, notificationId, notification)
        } catch (_: SecurityException) {
            // Permission can be revoked after the check. Keep processing server updates.
        }
    }

    fun cancelThreadRequests(envId: String, threadId: String) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val prefix = requestTagPrefix(envId, threadId)
        for (alert in manager.activeNotifications) {
            if (alert.tag?.startsWith(prefix) == true) manager.cancel(alert.tag, alert.id)
        }
    }

    fun cancelPendingRequest(envId: String, threadId: String, requestId: String) {
        val tag = requestTag(envId, threadId, requestId)
        NotificationManagerCompat.from(context).cancel(tag, tag.hashCode())
    }

    private fun threadPendingIntent(envId: String, threadId: String, requestCode: Int): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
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

    private fun approvalActionPendingIntent(
        envId: String,
        threadId: String,
        requestId: String,
        decision: String,
        notificationId: Int,
    ): PendingIntent {
        val intent = Intent(context, NotificationActionReceiver::class.java).apply {
            identifier = requestTag(envId, threadId, requestId)
            putExtra(EXTRA_ENV_ID, envId)
            putExtra(EXTRA_THREAD_ID, threadId)
            putExtra(EXTRA_REQUEST_ID, requestId)
            putExtra(EXTRA_DECISION, decision)
        }
        return PendingIntent.getBroadcast(
            context,
            (notificationId * 31) + decision.hashCode(),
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
