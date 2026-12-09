package com.miden.wallet

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class PushAlertsFirebaseMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        super.onNewToken(token)
        if (token.isNotEmpty()) {
            PushAlertsPlugin.notifyTokenRefresh(token)
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        val data = message.data
        val notification = message.notification
        val category = data["category"]
        val severity = data["severity"]
        val route = PushAlertsLogic.sanitizeAlertRoute(data["route"])
        val primaryRoute = PushAlertsLogic.sanitizeAlertRoute(data["primaryRoute"] ?: route)
        val notifId = (data["notificationId"]?.toIntOrNull())
            ?: ((System.currentTimeMillis() and 0x7FFFFFFF).toInt().coerceAtLeast(4001))

        val request = PushAlertsDisplayRequest(
            notificationId = notifId,
            title = data["title"] ?: notification?.title ?: PushAlertsLogic.REDACTED_LOCKSCREEN_TITLE,
            body = data["body"] ?: notification?.body ?: PushAlertsLogic.REDACTED_LOCKSCREEN_BODY,
            route = route,
            primaryRoute = primaryRoute,
            primaryLabel = data["primaryLabel"] ?: PushAlertsLogic.defaultPrimaryLabel(category),
            channelId = PushAlertsLogic.resolveChannelId(data["channelId"], category, severity),
            severity = severity,
            alertId = data["alertId"],
            ruleId = data["ruleId"],
            category = category
        )
        PushAlertsNotifier.showNotification(applicationContext, request)
    }
}
