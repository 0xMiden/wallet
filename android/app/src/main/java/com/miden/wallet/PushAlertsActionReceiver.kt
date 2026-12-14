package com.miden.wallet

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class PushAlertsActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != PushAlertsLogic.ACTION_SNOOZE_24H) return
        val tappedAtMs = System.currentTimeMillis()

        val notificationId = intent.getIntExtra(PushAlertsLogic.EXTRA_NOTIFICATION_ID, 0)
        if (notificationId != 0) {
            PushAlertsNotifier.cancelNotification(context, notificationId)
        }

        val event = PushAlertsActionEvent(
            type = "snooze",
            route = PushAlertsLogic.FALLBACK_ROUTE,
            alertId = intent.getStringExtra(PushAlertsLogic.EXTRA_ALERT_ID),
            ruleId = intent.getStringExtra(PushAlertsLogic.EXTRA_RULE_ID),
            category = intent.getStringExtra(PushAlertsLogic.EXTRA_CATEGORY),
            notificationId = if (notificationId != 0) notificationId.toString() else null,
            tappedAtMs = tappedAtMs
        )
        PushAlertsPlugin.dispatchOrBufferAction(event, context)
    }
}
