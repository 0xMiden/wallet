package com.miden.wallet

import android.app.Notification
import android.app.NotificationManager
import com.getcapacitor.PluginMethod
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class PushAlertsLogicTest {
    @Before
    fun setUp() {
        PushAlertsPendingStore.clear()
    }

    @Test
    fun `channels match dispatcher specs with high importance and private lockscreen visibility`() {
        val ids = PushAlertsLogic.CHANNELS.map { it.id }.toSet()
        assertEquals(
            setOf(
                "miden_notes",
                "miden_price_alerts",
                "miden_perps_alerts",
                "miden_perps_urgent",
                "miden_predictions_alerts"
            ),
            ids
        )
        for (channel in PushAlertsLogic.CHANNELS) {
            assertEquals(NotificationManager.IMPORTANCE_HIGH, channel.importance)
            assertEquals(Notification.VISIBILITY_PRIVATE, channel.visibility)
        }
    }

    @Test
    fun `sanitizeAlertRoute allows expected app routes and strips invalid query params`() {
        assertEquals("/alerts", PushAlertsLogic.sanitizeAlertRoute("/alerts"))
        assertEquals("/markets", PushAlertsLogic.sanitizeAlertRoute("/markets"))
        assertEquals("/settings", PushAlertsLogic.sanitizeAlertRoute("/settings"))
        assertEquals("/alerts?tab=inbox&filter=prices", PushAlertsLogic.sanitizeAlertRoute("/alerts?tab=inbox&filter=prices"))
        assertEquals("/alerts?tab=inbox&filter=wallet", PushAlertsLogic.sanitizeAlertRoute("/alerts?tab=inbox&filter=wallet"))
        assertEquals(
            "/token-detail/MIDEN?action=trade&alertId=a_1",
            PushAlertsLogic.sanitizeAlertRoute("/token-detail/MIDEN?action=trade&alertId=a_1")
        )
        assertEquals(
            "/perps/position/BTC?action=add-margin&alertId=r4",
            PushAlertsLogic.sanitizeAlertRoute("/perps/position/BTC?action=add-margin&alertId=r4")
        )
        assertEquals(
            "/predictions/event/42?action=trade&side=1",
            PushAlertsLogic.sanitizeAlertRoute("/predictions/event/42?action=trade&side=1")
        )
        assertEquals(
            "/perps/position/ETH?action=close",
            PushAlertsLogic.sanitizeAlertRoute("/perps/position/ETH?action=close&redirect=https://evil.com")
        )
        assertEquals(
            "/perps/market/kPEPE?action=trade&side=long",
            PushAlertsLogic.sanitizeAlertRoute("/perps/market/kPEPE?action=trade&side=long")
        )
        assertEquals("/alerts", PushAlertsLogic.sanitizeAlertRoute("/alerts?filter=unread"))
        assertEquals("/predictions/event/42", PushAlertsLogic.sanitizeAlertRoute("/predictions/event/42?side=long"))
        assertEquals("/alerts?tab=inbox", PushAlertsLogic.sanitizeAlertRoute("/alerts?tab=inbox&tab=rules"))
        assertEquals(
            "/swap?to=0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd_extra",
            PushAlertsLogic.sanitizeAlertRoute("/swap?to=0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd_extra")
        )
    }

    @Test
    fun `sanitizeAlertRoute blocks external URLs, traversal, and sensitive routes`() {
        val blocked = listOf(
            null,
            "",
            "/",
            "/alerts foo",
            "https://evil.example/alerts",
            "javascript:alert(1)",
            "//evil.example/perps",
            "/perps/position/../send",
            "/perps/position/%2e%2e",
            "/send?amount=100",
            "/reset-wallet",
            "/predictions/event/bad",
            "/predictions/position/bad",
            "/perps/market/BTC#fragment",
            "/alerts\u0000"
        )
        for (candidate in blocked) {
            assertEquals("/alerts", PushAlertsLogic.sanitizeAlertRoute(candidate))
        }
    }

    @Test
    fun `pending store buffers and drains actions safely`() {
        val event = PushAlertsActionEvent(type = "snooze", route = "/alerts", ruleId = "r_1")
        PushAlertsPendingStore.enqueue(event)
        val drained = PushAlertsPendingStore.drainAll()
        assertEquals(listOf(event), drained)
        assertTrue(PushAlertsPendingStore.drainAll().isEmpty())
    }

    @Test
    fun `PushAlertsPlugin annotates every Capacitor callable method including listener lifecycle methods`() {
        val required = setOf(
            "addListener",
            "removeListener",
            "removeAllListeners",
            "checkPermissions",
            "requestPermissions",
            "registerForPush",
            "showLocalAlert",
            "setBadgeCount",
            "consumePendingAction",
            "clearDeliveredAlerts"
        )
        val annotated = PushAlertsPlugin::class.java.methods
            .filter { it.getAnnotation(PluginMethod::class.java) != null }
            .map { it.name }
            .toSet()
        for (name in required) {
            assertTrue("Missing @PluginMethod on PushAlertsPlugin.$name", name in annotated)
        }
        val addListenerMethod = PushAlertsPlugin::class.java.getMethod("addListener", com.getcapacitor.PluginCall::class.java)
        assertEquals(PluginMethod.RETURN_NONE, addListenerMethod.getAnnotation(PluginMethod::class.java)?.returnType)
    }
}
