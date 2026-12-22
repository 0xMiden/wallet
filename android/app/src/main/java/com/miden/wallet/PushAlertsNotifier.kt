package com.miden.wallet

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

data class PushAlertsDisplayRequest(
    val notificationId: Int,
    val title: String,
    val body: String,
    val route: String,
    val primaryRoute: String,
    val primaryLabel: String,
    val channelId: String,
    val severity: String?,
    val alertId: String?,
    val ruleId: String?,
    val category: String?
)

internal enum class PushAlertsPostResult {
    SHOWN,
    SUPPRESSED,
    FAILED
}

object PushAlertsNotifier {
    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        for (spec in PushAlertsLogic.CHANNELS) {
            if (manager.getNotificationChannel(spec.id) != null) continue
            val channel = NotificationChannel(spec.id, spec.name, spec.importance).apply {
                description = spec.description
                lockscreenVisibility = spec.visibility
                enableVibration(true)
            }
            manager.createNotificationChannel(channel)
        }
    }

    fun buildLaunchIntent(
        context: Context,
        route: String,
        request: PushAlertsDisplayRequest
    ): Intent {
        val safeRoute = PushAlertsLogic.sanitizeAlertRoute(route)
        return Intent(context, PushAlertsNotificationActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(PushAlertsLogic.EXTRA_FROM_ALERT, true)
            putExtra(PushAlertsLogic.EXTRA_ROUTE, safeRoute)
            putExtra(PushAlertsLogic.EXTRA_NOTIFICATION_ID, request.notificationId)
            request.alertId?.let { putExtra(PushAlertsLogic.EXTRA_ALERT_ID, it) }
            request.ruleId?.let { putExtra(PushAlertsLogic.EXTRA_RULE_ID, it) }
            request.category?.let { putExtra(PushAlertsLogic.EXTRA_CATEGORY, it) }
        }
    }

    fun buildSnoozeBroadcastIntent(context: Context, request: PushAlertsDisplayRequest): Intent {
        return Intent(context, PushAlertsActionReceiver::class.java).apply {
            action = PushAlertsLogic.ACTION_SNOOZE_24H
            putExtra(PushAlertsLogic.EXTRA_NOTIFICATION_ID, request.notificationId)
            request.alertId?.let { putExtra(PushAlertsLogic.EXTRA_ALERT_ID, it) }
            request.ruleId?.let { putExtra(PushAlertsLogic.EXTRA_RULE_ID, it) }
            request.category?.let { putExtra(PushAlertsLogic.EXTRA_CATEGORY, it) }
        }
    }

    fun buildNotification(context: Context, request: PushAlertsDisplayRequest): Notification {
        ensureChannels(context)
        val channelId = PushAlertsLogic.resolveChannelId(request.channelId, request.category, request.severity)

        // The intent action and component distinguish the buttons without truncating the notification ID.
        val contentIntent = buildLaunchIntent(context, request.route, request)
        val contentPending = PendingIntent.getActivity(
            context,
            request.notificationId,
            contentIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val primaryIntent = buildLaunchIntent(context, request.primaryRoute, request).apply {
            action = PushAlertsLogic.ACTION_OPEN_PRIMARY
        }
        val primaryPending = PendingIntent.getActivity(
            context,
            request.notificationId,
            primaryIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val snoozeIntent = buildSnoozeBroadcastIntent(context, request)
        val snoozePending = PendingIntent.getBroadcast(
            context,
            request.notificationId,
            snoozeIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val publicVersion = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_stat_bread_alerts)
            .setContentTitle(PushAlertsLogic.REDACTED_LOCKSCREEN_TITLE)
            .setContentText(PushAlertsLogic.REDACTED_LOCKSCREEN_BODY)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .build()

        val priority = if (request.severity == "urgent") {
            NotificationCompat.PRIORITY_MAX
        } else {
            NotificationCompat.PRIORITY_HIGH
        }

        return NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_stat_bread_alerts)
            .setContentTitle(request.title)
            .setContentText(request.body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(request.body))
            .setPriority(priority)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setAutoCancel(true)
            .setContentIntent(contentPending)
            .addAction(0, request.primaryLabel, primaryPending)
            .addAction(0, "Snooze 24h", snoozePending)
            .build()
    }

    internal fun showNotification(context: Context, request: PushAlertsDisplayRequest): PushAlertsPostResult {
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) {
            return PushAlertsPostResult.SUPPRESSED
        }
        val notification = buildNotification(context, request)
        return try {
            manager.notify(request.notificationId, notification)
            PushAlertsPostResult.SHOWN
        } catch (_: SecurityException) {
            PushAlertsPostResult.FAILED
        }
    }

    fun cancelNotification(context: Context, notificationId: Int) {
        try {
            NotificationManagerCompat.from(context).cancel(notificationId)
        } catch (_: SecurityException) {
            // Ignored
        }
    }
}
