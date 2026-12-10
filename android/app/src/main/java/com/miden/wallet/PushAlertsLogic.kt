package com.miden.wallet

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import com.getcapacitor.JSObject
import org.json.JSONArray
import org.json.JSONObject

data class PushAlertsChannelSpec(
    val id: String,
    val name: String,
    val description: String,
    val importance: Int = NotificationManager.IMPORTANCE_HIGH,
    val visibility: Int = Notification.VISIBILITY_PRIVATE
)

data class PushAlertsActionEvent(
    val type: String,
    val route: String,
    val alertId: String? = null,
    val ruleId: String? = null,
    val category: String? = null,
    val notificationId: String? = null
) {
    fun toJSObject(): JSObject {
        val obj = JSObject()
        obj.put("type", type)
        obj.put("route", route)
        if (!alertId.isNullOrEmpty()) obj.put("alertId", alertId)
        if (!ruleId.isNullOrEmpty()) obj.put("ruleId", ruleId)
        if (!category.isNullOrEmpty()) obj.put("category", category)
        if (!notificationId.isNullOrEmpty()) obj.put("notificationId", notificationId)
        return obj
    }
}

object PushAlertsLogic {
    const val FALLBACK_ROUTE = "/alerts"
    const val REDACTED_LOCKSCREEN_TITLE = "Bread"
    const val REDACTED_LOCKSCREEN_BODY = "Open Bread to view your alert"

    const val ACTION_OPEN_PRIMARY = "com.miden.wallet.alerts.OPEN_PRIMARY"
    const val ACTION_SNOOZE_24H = "com.miden.wallet.alerts.SNOOZE_24H"

    const val EXTRA_FROM_ALERT = "miden_alert_from_notification"
    const val EXTRA_ROUTE = "miden_alert_route"
    const val EXTRA_ALERT_ID = "miden_alert_id"
    const val EXTRA_RULE_ID = "miden_alert_rule_id"
    const val EXTRA_CATEGORY = "miden_alert_category"
    const val EXTRA_NOTIFICATION_ID = "miden_alert_notification_id"

    private const val MAX_ROUTE_LENGTH = 512

    val CHANNELS: List<PushAlertsChannelSpec> = listOf(
        PushAlertsChannelSpec(
            id = "miden_notes",
            name = "Notes",
            description = "Privacy-preserving notifications for incoming notes"
        ),
        PushAlertsChannelSpec(
            id = "miden_price_alerts",
            name = "Price Alerts",
            description = "Token price threshold and movement alerts"
        ),
        PushAlertsChannelSpec(
            id = "miden_perps_alerts",
            name = "Perps Alerts",
            description = "Privacy-preserving margin and order execution alerts"
        ),
        PushAlertsChannelSpec(
            id = "miden_perps_urgent",
            name = "Urgent Position Alerts",
            description = "Urgent margin health and liquidation proximity alerts"
        ),
        PushAlertsChannelSpec(
            id = "miden_predictions_alerts",
            name = "Prediction Alerts",
            description = "Privacy-preserving outcome settlement and order alerts"
        )
    )

    private val STATIC_ROUTES = setOf(
        "/me",
        "/receive",
        "/settings",
        "/settings/notifications",
        "/markets",
        "/markets/spot",
        "/markets/perps",
        "/markets/predictions",
        "/alerts",
        "/history",
        "/swap",
        "/perps",
        "/predictions"
    )

    private val PARAM_ROUTE_PATTERNS: List<Pair<String, Regex>> = listOf(
        "/receive/near-intents/" to Regex("^[A-Za-z0-9._-]{1,80}$"),
        "/history-details/" to Regex("^[A-Za-z0-9._:-]{1,96}$"),
        "/token-detail/" to Regex("^[A-Za-z0-9._-]{1,80}$"),
        "/perps/market/" to Regex("^[A-Za-z0-9_-]{1,32}$"),
        "/perps/position/" to Regex("^[A-Za-z0-9_-]{1,32}$"),
        "/predictions/event/" to Regex("^(?:0|[1-9][0-9]{0,9})$"),
        "/predictions/position/" to Regex("^(?:0|[1-9][0-9]{0,9})$")
    )

    private val ALLOWED_TABS = setOf("inbox", "rules", "settings")
    private val ALLOWED_FILTERS = setOf("all", "urgent", "prices", "perps", "predictions", "wallet")
    private val SAFE_ALERT_ID = Regex("^[A-Za-z0-9_-]{1,80}$")
    private val SAFE_TO_TOKEN = Regex("^[A-Za-z0-9._-]{1,80}$")

    fun resolveChannelId(explicitChannelId: String?, category: String?, severity: String?): String {
        if (!explicitChannelId.isNullOrEmpty() && CHANNELS.any { it.id == explicitChannelId }) {
            return explicitChannelId
        }
        return when (category) {
            "perps" -> if (severity == "urgent") "miden_perps_urgent" else "miden_perps_alerts"
            "predictions" -> "miden_predictions_alerts"
            "prices" -> "miden_price_alerts"
            else -> "miden_notes"
        }
    }

    fun defaultPrimaryLabel(category: String?): String = when (category) {
        "perps" -> "Add Margin"
        "predictions" -> "Open Event"
        "prices" -> "Open Market"
        "fill" -> "View Fill"
        else -> "Claim Note"
    }

    fun sanitizeAlertRoute(raw: String?): String {
        val trimmed = raw?.trim() ?: return FALLBACK_ROUTE
        if (trimmed.isEmpty() ||
            trimmed.length > MAX_ROUTE_LENGTH ||
            !trimmed.startsWith("/") ||
            trimmed.startsWith("//") ||
            trimmed.contains("\\") ||
            trimmed.contains("..") ||
            trimmed.contains("%") ||
            trimmed.contains("#") ||
            trimmed.any { it.isISOControl() || it.isWhitespace() }
        ) {
            return FALLBACK_ROUTE
        }

        val queryIdx = trimmed.indexOf('?')
        val path = if (queryIdx >= 0) trimmed.substring(0, queryIdx) else trimmed
        val query = if (queryIdx >= 0 && queryIdx + 1 < trimmed.length) trimmed.substring(queryIdx + 1) else null

        if (!isAllowedPath(path)) {
            return FALLBACK_ROUTE
        }
        if (query.isNullOrEmpty()) {
            return path
        }

        val seen = mutableSetOf<String>()
        val safeParams = query.split('&').mapNotNull { pair ->
            val eqIdx = pair.indexOf('=')
            if (eqIdx <= 0 || eqIdx + 1 >= pair.length) return@mapNotNull null
            val key = pair.substring(0, eqIdx)
            val value = pair.substring(eqIdx + 1)
            if (!seen.contains(key) && isAllowedQueryParam(path, key, value)) {
                seen.add(key)
                "$key=$value"
            } else null
        }

        return if (safeParams.isEmpty()) path else "$path?${safeParams.joinToString("&")}"
    }

    private fun isAllowedPath(path: String): Boolean {
        if (STATIC_ROUTES.contains(path)) return true
        for ((prefix, pattern) in PARAM_ROUTE_PATTERNS) {
            if (path.startsWith(prefix)) {
                val seg = path.substring(prefix.length)
                if (seg.isNotEmpty() && !seg.contains("/") && pattern.matches(seg)) {
                    return true
                }
            }
        }
        return false
    }

    private fun isAllowedQueryParam(path: String, key: String, value: String): Boolean {
        val alertId = SAFE_ALERT_ID.matches(value)
        if (path == "/alerts") return (key == "tab" && ALLOWED_TABS.contains(value)) || (key == "filter" && ALLOWED_FILTERS.contains(value))
        if (path == "/history") return (key == "filter" && value == "pending") || (key == "view" && value == "list") || (key == "alertId" && alertId)
        if (path.startsWith("/token-detail/")) return (key == "action" && value == "trade") || (key == "alertId" && alertId)
        if (path == "/swap") return (key == "to" && SAFE_TO_TOKEN.matches(value)) || (key == "alertId" && alertId)
        if (path.startsWith("/perps/market/")) return (key == "action" && value == "trade") || (key == "side" && value in setOf("long", "short")) || (key == "alertId" && alertId)
        if (path.startsWith("/perps/position/")) return (key == "action" && value in setOf("add-margin", "close", "tpsl")) || (key == "alertId" && alertId)
        if (path.startsWith("/predictions/event/")) return (key == "action" && value == "trade") || (key == "side" && value in setOf("0", "1")) || (key == "alertId" && alertId)
        if (path.startsWith("/predictions/position/")) return key == "alertId" && alertId
        return false
    }

    fun extractFromIntent(intent: Intent?): PushAlertsActionEvent? {
        if (intent == null) return null
        val isFromAlert = intent.getBooleanExtra(EXTRA_FROM_ALERT, false)
        val isFcmTrayFallback =
            intent.hasExtra("google.message_id") && (intent.hasExtra("route") || intent.hasExtra("alertId"))
        if (!isFromAlert && !isFcmTrayFallback) {
            return null
        }
        val rawRoute = if (isFromAlert) intent.getStringExtra(EXTRA_ROUTE) else intent.getStringExtra("route")
        val route = sanitizeAlertRoute(rawRoute)
        val alertId = intent.getStringExtra(EXTRA_ALERT_ID) ?: intent.getStringExtra("alertId")
        val ruleId = intent.getStringExtra(EXTRA_RULE_ID) ?: intent.getStringExtra("ruleId")
        val category = intent.getStringExtra(EXTRA_CATEGORY) ?: intent.getStringExtra("category")
        val notificationId = if (intent.hasExtra(EXTRA_NOTIFICATION_ID)) {
            intent.getIntExtra(EXTRA_NOTIFICATION_ID, 0).toString()
        } else {
            null
        }
        return PushAlertsActionEvent(
            type = "navigate",
            route = route,
            alertId = alertId,
            ruleId = ruleId,
            category = category,
            notificationId = notificationId
        )
    }
}

object PushAlertsPendingStore {
    private const val PREFS_NAME = "miden_push_alerts_pending"
    private const val KEY_QUEUE = "pending_actions"
    private const val MAX_ITEMS = 16
    private val lock = Any()
    private val pendingMemory = ArrayList<PushAlertsActionEvent>()

    private fun readPersisted(context: Context): ArrayList<PushAlertsActionEvent> {
        val raw = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(KEY_QUEUE, null)
            ?: return ArrayList()
        val list = ArrayList<PushAlertsActionEvent>()
        try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val type = obj.optString("type", "")
                val route = obj.optString("route", "")
                if (type.isEmpty() || route.isEmpty()) continue
                list.add(
                    PushAlertsActionEvent(
                        type = type,
                        route = PushAlertsLogic.sanitizeAlertRoute(route),
                        alertId = obj.optString("alertId", "").ifEmpty { null },
                        ruleId = obj.optString("ruleId", "").ifEmpty { null },
                        category = obj.optString("category", "").ifEmpty { null },
                        notificationId = obj.optString("notificationId", "").ifEmpty { null }
                    )
                )
            }
        } catch (_: Throwable) {
            // Corrupted preferences are ignored and cleared on next write
        }
        return list
    }

    private fun writePersisted(context: Context, items: List<PushAlertsActionEvent>) {
        val editor = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
        if (items.isEmpty()) {
            editor.remove(KEY_QUEUE).apply()
            return
        }
        val arr = JSONArray()
        for (item in items) {
            val obj = JSONObject()
            obj.put("type", item.type)
            obj.put("route", item.route)
            item.alertId?.let { obj.put("alertId", it) }
            item.ruleId?.let { obj.put("ruleId", it) }
            item.category?.let { obj.put("category", it) }
            item.notificationId?.let { obj.put("notificationId", it) }
            arr.put(obj)
        }
        editor.putString(KEY_QUEUE, arr.toString()).apply()
    }

    @JvmOverloads
    fun enqueue(event: PushAlertsActionEvent, context: Context? = null) {
        synchronized(lock) {
            if (context != null) {
                val combined = readPersisted(context.applicationContext)
                if (pendingMemory.isNotEmpty()) {
                    combined.addAll(pendingMemory)
                    pendingMemory.clear()
                }
                combined.add(event)
                while (combined.size > MAX_ITEMS) combined.removeAt(0)
                writePersisted(context.applicationContext, combined)
                return
            }
            pendingMemory.add(event)
            while (pendingMemory.size > MAX_ITEMS) {
                pendingMemory.removeAt(0)
            }
        }
    }

    @JvmOverloads
    fun drainAll(context: Context? = null): List<PushAlertsActionEvent> {
        synchronized(lock) {
            if (context != null) {
                val combined = readPersisted(context.applicationContext)
                if (pendingMemory.isNotEmpty()) {
                    combined.addAll(pendingMemory)
                    pendingMemory.clear()
                }
                writePersisted(context.applicationContext, emptyList())
                return combined.takeLast(MAX_ITEMS)
            }
            if (pendingMemory.isEmpty()) return emptyList()
            val copy = pendingMemory.toList()
            pendingMemory.clear()
            return copy
        }
    }

    @JvmOverloads
    fun clear(context: Context? = null) {
        synchronized(lock) {
            pendingMemory.clear()
            if (context != null) {
                writePersisted(context.applicationContext, emptyList())
            }
        }
    }
}
