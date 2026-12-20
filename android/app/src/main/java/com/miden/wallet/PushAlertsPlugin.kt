package com.miden.wallet

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationManagerCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.lang.ref.WeakReference

@CapacitorPlugin(
    name = "PushAlerts",
    permissions = [
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = PushAlertsPlugin.NOTIFICATIONS_ALIAS)
    ]
)
class PushAlertsPlugin : Plugin() {
    companion object {
        const val NOTIFICATIONS_ALIAS = "notifications"
        private const val ALERT_ACTION = "alertAction"
        private const val LEGACY_NOTE_NOTIFICATION_ID = 1001
        private val instanceLock = Any()
        private var activeInstance: WeakReference<PushAlertsPlugin>? = null

        internal fun captureNotificationTap(context: Context, intent: Intent): Boolean {
            if (!intent.getBooleanExtra(PushAlertsLogic.EXTRA_FROM_ALERT, false)) return false
            val event = PushAlertsLogic.extractFromIntent(intent) ?: return false
            val notificationId = intent.getIntExtra(PushAlertsLogic.EXTRA_NOTIFICATION_ID, 0)
            if (notificationId != 0) {
                PushAlertsNotifier.cancelNotification(context, notificationId)
            }
            intent.removeExtra(PushAlertsLogic.EXTRA_FROM_ALERT)
            dispatchOrBufferAction(event, context)
            return true
        }

        fun dispatchOrBufferAction(event: PushAlertsActionEvent, context: Context) {
            val appContext = context.applicationContext
            synchronized(instanceLock) {
                val plugin = activeInstance?.get()
                if (plugin == null) {
                    PushAlertsPendingStore.enqueue(event, appContext)
                } else {
                    plugin.execute { plugin.deliverOrBufferAction(event, appContext) }
                }
            }
        }

        fun notifyTokenRefresh(token: String) {
            synchronized(instanceLock) {
                val plugin = activeInstance?.get() ?: return
                plugin.execute {
                    val isCurrent = synchronized(instanceLock) {
                        activeInstance?.get() === plugin && plugin.pendingListenerResets == 0
                    }
                    if (isCurrent) {
                        val data = JSObject()
                        data.put("token", token)
                        data.put("platform", "android")
                        plugin.notifyListeners("pushTokenRefresh", data)
                    }
                }
            }
        }
    }

    private var pendingListenerResets = 0

    override fun load() {
        super.load()
        synchronized(instanceLock) {
            activeInstance = WeakReference(this)
        }
        PushAlertsNotifier.ensureChannels(context)
    }

    override fun handleOnDestroy() {
        synchronized(instanceLock) {
            if (activeInstance?.get() === this) {
                activeInstance = null
            }
        }
        super.handleOnDestroy()
    }

    private fun deliverOrBufferAction(event: PushAlertsActionEvent, appContext: Context) {
        synchronized(instanceLock) {
            if (activeInstance?.get() !== this) {
                dispatchOrBufferAction(event, appContext)
                return
            }
            if (pendingListenerResets > 0 || !hasListeners(ALERT_ACTION)) {
                PushAlertsPendingStore.enqueue(event, appContext)
                return
            }
        }
        notifyListeners(ALERT_ACTION, event.toJSObject())
    }

    private fun claimPendingActions(): List<PushAlertsActionEvent> = synchronized(instanceLock) {
        if (activeInstance?.get() === this && pendingListenerResets == 0) {
            PushAlertsPendingStore.drainAll(context)
        } else {
            emptyList()
        }
    }

    @PluginMethod(returnType = PluginMethod.RETURN_NONE)
    override fun addListener(call: PluginCall) {
        super.addListener(call)
        if (call.getString("eventName") == ALERT_ACTION) {
            val appContext = context.applicationContext
            for (event in claimPendingActions()) {
                deliverOrBufferAction(event, appContext)
            }
        }
    }

    override fun removeAllListeners() {
        // Bridge.reset invalidates callbacks before the executor clears its listener collection.
        synchronized(instanceLock) {
            pendingListenerResets++
            execute {
                super.removeAllListeners()
                synchronized(instanceLock) { pendingListenerResets-- }
            }
        }
    }

    private fun permissionStateString(): String {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            when (getPermissionState(NOTIFICATIONS_ALIAS)) {
                PermissionState.GRANTED -> if (NotificationManagerCompat.from(context).areNotificationsEnabled()) "granted" else "denied"
                PermissionState.DENIED -> "denied"
                else -> "prompt"
            }
        } else {
            if (NotificationManagerCompat.from(context).areNotificationsEnabled()) "granted" else "denied"
        }
    }

    @PluginMethod
    override fun checkPermissions(call: PluginCall) {
        val result = JSObject()
        result.put("display", permissionStateString())
        call.resolve(result)
    }

    @PluginMethod
    override fun requestPermissions(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || getPermissionState(NOTIFICATIONS_ALIAS) == PermissionState.GRANTED) {
            val result = JSObject()
            result.put("display", permissionStateString())
            call.resolve(result)
            return
        }
        requestPermissionForAlias(NOTIFICATIONS_ALIAS, call, "notificationsPermissionCallback")
    }

    @PermissionCallback
    private fun notificationsPermissionCallback(call: PluginCall) {
        val result = JSObject()
        result.put("display", permissionStateString())
        call.resolve(result)
    }

    @PluginMethod
    fun registerForPush(call: PluginCall) {
        PushTokenBridge.fetchToken(context) { token, supported, reason ->
            val result = JSObject()
            result.put("token", token ?: org.json.JSONObject.NULL)
            result.put("supported", supported)
            if (!reason.isNullOrEmpty()) {
                result.put("reason", reason)
            }
            call.resolve(result)
        }
    }

    @PluginMethod
    fun showLocalAlert(call: PluginCall) {
        val silent = call.getBoolean("silent", false) ?: false
        if (silent) {
            val result = JSObject()
            result.put("shown", false)
            call.resolve(result)
            return
        }

        val notificationId = call.getInt("notificationId", (System.currentTimeMillis() and 0xFFFFFF).toInt()) ?: 1001
        val category = call.getString("category")
        val severity = call.getString("severity")
        val route = PushAlertsLogic.sanitizeAlertRoute(call.getString("route"))
        val primaryRoute = PushAlertsLogic.sanitizeAlertRoute(call.getString("primaryRoute") ?: route)
        val primaryLabel = call.getString("primaryLabel") ?: PushAlertsLogic.defaultPrimaryLabel(category)
        val channelId = PushAlertsLogic.resolveChannelId(call.getString("channelId"), category, severity)

        val request = PushAlertsDisplayRequest(
            notificationId = notificationId,
            title = call.getString("title") ?: PushAlertsLogic.REDACTED_LOCKSCREEN_TITLE,
            body = call.getString("body") ?: PushAlertsLogic.REDACTED_LOCKSCREEN_BODY,
            route = route,
            primaryRoute = primaryRoute,
            primaryLabel = primaryLabel,
            channelId = channelId,
            severity = severity,
            alertId = call.getString("alertId"),
            ruleId = call.getString("ruleId"),
            category = category
        )

        val outcome = PushAlertsNotifier.showNotification(context, request)
        val result = JSObject()
        result.put("shown", outcome == PushAlertsPostResult.SHOWN)
        result.put("identifier", "miden-alert-$notificationId")
        if (outcome == PushAlertsPostResult.FAILED) {
            result.put("failure", "post_failed")
        }
        call.resolve(result)
    }

    @PluginMethod
    fun setBadgeCount(call: PluginCall) {
        val count = (call.getInt("count", 0) ?: 0).coerceAtLeast(0)
        val result = JSObject()
        result.put("count", count)
        call.resolve(result)
    }

    @PluginMethod
    fun consumePendingAction(call: PluginCall) {
        val array = JSArray()
        for (event in claimPendingActions()) {
            array.put(event.toJSObject())
        }
        val result = JSObject()
        result.put("actions", array)
        call.resolve(result)
    }

    @PluginMethod
    fun clearDeliveredAlerts(call: PluginCall) {
        val forWalletReset = call.getBoolean("forWalletReset", false) == true
        val identifiers = call.getArray("identifiers")
        if (!forWalletReset && identifiers != null && identifiers.length() > 0) {
            for (i in 0 until identifiers.length()) {
                val raw = identifiers.optString(i, "")
                val numeric = raw.removePrefix("miden-alert-").toIntOrNull()
                if (numeric != null) {
                    PushAlertsNotifier.cancelNotification(context, numeric)
                }
            }
        } else {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            val alertChannels = PushAlertsLogic.CHANNELS.map { it.id }.toSet()
            nm?.run {
                for (sbn in activeNotifications) {
                    val legacyNote = sbn.notification.channelId == "miden_notes" &&
                        sbn.id == LEGACY_NOTE_NOTIFICATION_ID && sbn.tag == null
                    val resetRewards = forWalletReset && sbn.notification.channelId == "miden_rewards_alerts"
                    if (resetRewards || (sbn.notification.channelId in alertChannels && !(forWalletReset && legacyNote))) {
                        cancel(sbn.tag, sbn.id)
                    }
                }
            }
        }
        if (forWalletReset && !synchronized(instanceLock) { PushAlertsPendingStore.clearForWalletReset(context) }) {
            call.reject("Could not clear buffered wallet alerts")
            return
        }
        call.resolve()
    }
}
