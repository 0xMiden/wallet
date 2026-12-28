package com.miden.wallet

import android.app.Activity
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.getcapacitor.Bridge
import com.getcapacitor.JSObject
import com.getcapacitor.MessageHandler
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginHandle
import java.util.ArrayDeque
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.Mockito
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.TIRAMISU])
class PushAlertsNotifierTest {
    private lateinit var app: Application

    @Before
    fun setUp() {
        app = RuntimeEnvironment.getApplication()
        PushAlertsPendingStore.drainAll(app)
    }

    @Test
    fun `builds VISIBILITY_PRIVATE notification with redacted publicVersion and silent Snooze 24h broadcast action`() {
        val request = PushAlertsDisplayRequest(
            notificationId = 2042,
            title = "Urgent margin alert",
            body = "Margin level is near threshold.",
            route = "/perps/position/BTC?action=add-margin&alertId=a_9",
            primaryRoute = "/perps/position/BTC?action=add-margin&alertId=a_9",
            primaryLabel = "Add Margin",
            channelId = "miden_perps_urgent",
            severity = "urgent",
            alertId = "a_9",
            ruleId = "rule_9",
            category = "perps"
        )

        val notification = PushAlertsNotifier.buildNotification(app, request)
        assertEquals(NotificationCompat.VISIBILITY_PRIVATE, notification.visibility)
        assertNotNull(notification.publicVersion)
        assertEquals(Notification.VISIBILITY_PUBLIC, notification.publicVersion.visibility)
        assertEquals(
            PushAlertsLogic.REDACTED_LOCKSCREEN_TITLE,
            notification.publicVersion.extras.getString(Notification.EXTRA_TITLE)
        )
        assertEquals(
            PushAlertsLogic.REDACTED_LOCKSCREEN_BODY,
            notification.publicVersion.extras.getString(Notification.EXTRA_TEXT)
        )

        // All 5 channels registered with VISIBILITY_PRIVATE
        val nm = app.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        for (spec in PushAlertsLogic.CHANNELS) {
            val ch = nm.getNotificationChannel(spec.id)
            assertNotNull("Channel ${spec.id} created", ch)
            assertEquals(Notification.VISIBILITY_PRIVATE, ch.lockscreenVisibility)
        }

        // Actions: [Primary (Activity), Snooze 24h (Broadcast)]
        assertEquals(2, notification.actions.size)
        val primaryShadow = Shadows.shadowOf(notification.actions[0].actionIntent)
        val snoozeShadow = Shadows.shadowOf(notification.actions[1].actionIntent)
        assertTrue(primaryShadow.isActivity)
        assertTrue(snoozeShadow.isBroadcastIntent)
        assertFalse(snoozeShadow.isActivity)
        assertEquals(PushAlertsLogic.ACTION_SNOOZE_24H, snoozeShadow.savedIntent.action)
    }

    @Test
    fun `PushAlertsActionReceiver records snooze event silently without starting activity`() {
        val receiver = PushAlertsActionReceiver()
        val intent = Intent(app, PushAlertsActionReceiver::class.java).apply {
            action = PushAlertsLogic.ACTION_SNOOZE_24H
            putExtra(PushAlertsLogic.EXTRA_NOTIFICATION_ID, 2042)
            putExtra(PushAlertsLogic.EXTRA_ALERT_ID, "a_9")
            putExtra(PushAlertsLogic.EXTRA_RULE_ID, "rule_9")
            putExtra(PushAlertsLogic.EXTRA_CATEGORY, "perps")
        }

        val beforeTap = System.currentTimeMillis()
        receiver.onReceive(app, intent)
        val afterTap = System.currentTimeMillis()
        val drained = PushAlertsPendingStore.drainAll(app)
        assertEquals(1, drained.size)
        assertEquals("snooze", drained[0].type)
        assertEquals("rule_9", drained[0].ruleId)
        assertEquals("a_9", drained[0].alertId)
        assertTrue(drained[0].toJSObject().optLong("tappedAtMs") in beforeTap..afterTap)
        assertTrue(PushAlertsPendingStore.drainAll(app).isEmpty())
    }

    @Test
    fun `wallet reset clears tagged alerts and buffered actions but leaves the legacy note`() {
        val bridge = Mockito.mock(Bridge::class.java)
        Mockito.`when`(bridge.context).thenReturn(app)
        val plugin = PushAlertsPlugin()
        plugin.setBridge(bridge)
        val manager = app.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        plugin.load()
        try {
            val alert = NotificationCompat.Builder(app, "miden_perps_alerts")
                .setSmallIcon(R.drawable.ic_stat_bread_alerts)
                .build()
            val legacyNote = NotificationCompat.Builder(app, "miden_notes")
                .setSmallIcon(R.drawable.ic_stat_bread_alerts)
                .build()
            manager.createNotificationChannel(
                NotificationChannel("miden_rewards_alerts", "Seasonal Rewards", NotificationManager.IMPORTANCE_HIGH)
            )
            val rewards = NotificationCompat.Builder(app, "miden_rewards_alerts")
                .setSmallIcon(R.drawable.ic_stat_bread_alerts)
                .build()
            manager.notify("tagged", 2042, alert)
            manager.notify(1001, legacyNote)
            manager.notify(4001, rewards)
            PushAlertsPendingStore.enqueue(PushAlertsActionEvent("navigate", "/alerts", alertId = "old_alert"), app)
            var resolved = false
            val call = object : PluginCall(
                Mockito.mock(MessageHandler::class.java), "PushAlerts", "clear", "clearDeliveredAlerts",
                JSObject().put("forWalletReset", true)
            ) {
                override fun resolve() { resolved = true }
            }

            plugin.clearDeliveredAlerts(call)

            assertTrue(resolved)
            val remaining = manager.activeNotifications.map { it.id }.sorted()
            val pending = PushAlertsPendingStore.drainAll(app).map { it.alertId }
            assertEquals(Pair(listOf(1001), emptyList<String>()), Pair(remaining, pending))
        } finally {
            ReflectionHelpers.callInstanceMethod<Unit>(plugin, "handleOnDestroy")
        }
    }

    @Test
    fun `high deterministic notificationIds keep three distinct actions`() {
        for (highId in listOf(2_050_000_123, Int.MAX_VALUE)) {
            val request = PushAlertsDisplayRequest(
                notificationId = highId,
                title = "High ID alert",
                body = "Safe requestCode check",
                route = "/alerts",
                primaryRoute = "/perps",
                primaryLabel = "Open",
                channelId = "miden_perps_alerts",
                severity = "normal",
                alertId = "a_big",
                ruleId = "r_big",
                category = "perps"
            )
            val notification = PushAlertsNotifier.buildNotification(app, request)
            assertNotNull(notification.contentIntent)
            assertEquals(2, notification.actions.size)

            val contentShadow = Shadows.shadowOf(notification.contentIntent)
            val primaryShadow = Shadows.shadowOf(notification.actions[0].actionIntent)
            val snoozeShadow = Shadows.shadowOf(notification.actions[1].actionIntent)

            assertEquals(
                3,
                setOf(notification.contentIntent, notification.actions[0].actionIntent, notification.actions[1].actionIntent).size
            )

            assertEquals("/alerts", contentShadow.savedIntent.getStringExtra(PushAlertsLogic.EXTRA_ROUTE))
            assertEquals("a_big", contentShadow.savedIntent.getStringExtra(PushAlertsLogic.EXTRA_ALERT_ID))
            assertEquals(PushAlertsLogic.ACTION_OPEN_PRIMARY, primaryShadow.savedIntent.action)
            assertEquals("/perps", primaryShadow.savedIntent.getStringExtra(PushAlertsLogic.EXTRA_ROUTE))
            assertEquals(PushAlertsLogic.ACTION_SNOOZE_24H, snoozeShadow.savedIntent.action)
            assertEquals("r_big", snoozeShadow.savedIntent.getStringExtra(PushAlertsLogic.EXTRA_RULE_ID))
        }
    }

    @Test
    fun `notifications with the same low 29 bits keep their own action targets`() {
        val first = PushAlertsDisplayRequest(
            notificationId = 100,
            title = "Price alert",
            body = "Review your alerts",
            route = "/alerts?tab=inbox",
            primaryRoute = "/perps/position/BTC?action=add-margin&alertId=first",
            primaryLabel = "Open",
            channelId = "miden_perps_alerts",
            severity = "normal",
            alertId = "first",
            ruleId = "first_rule",
            category = "perps"
        )
        val second = first.copy(
            notificationId = first.notificationId + (1 shl 29),
            route = "/alerts?tab=rules",
            primaryRoute = "/perps/position/ETH?action=add-margin&alertId=second",
            alertId = "second",
            ruleId = "second_rule"
        )
        val oldNotification = PushAlertsNotifier.buildNotification(app, first)
        val newNotification = PushAlertsNotifier.buildNotification(app, second)

        for ((request, notification) in listOf(first to oldNotification, second to newNotification)) {
            val content = Shadows.shadowOf(notification.contentIntent).savedIntent
            val primary = Shadows.shadowOf(notification.actions[0].actionIntent).savedIntent
            val snooze = Shadows.shadowOf(notification.actions[1].actionIntent).savedIntent
            assertEquals(request.route, content.getStringExtra(PushAlertsLogic.EXTRA_ROUTE))
            assertEquals(request.primaryRoute, primary.getStringExtra(PushAlertsLogic.EXTRA_ROUTE))
            assertEquals(request.ruleId, snooze.getStringExtra(PushAlertsLogic.EXTRA_RULE_ID))
            for (intent in listOf(content, primary, snooze)) {
                assertEquals(request.notificationId, intent.getIntExtra(PushAlertsLogic.EXTRA_NOTIFICATION_ID, 0))
                assertEquals(request.alertId, intent.getStringExtra(PushAlertsLogic.EXTRA_ALERT_ID))
            }
        }
    }

    @Test
    fun `native show result distinguishes disabled notifications and posting failures`() {
        val bridge = Mockito.mock(Bridge::class.java)
        Mockito.`when`(bridge.context).thenReturn(app)
        val plugin = PushAlertsPlugin()
        plugin.setBridge(bridge)
        val handler = Mockito.mock(MessageHandler::class.java)
        val manager = Mockito.mock(NotificationManagerCompat::class.java)
        Mockito.`when`(manager.areNotificationsEnabled()).thenReturn(false, true, true)
        Mockito.doThrow(SecurityException("fixture posting error")).doNothing().`when`(manager)
            .notify(Mockito.anyInt(), Mockito.any(Notification::class.java))

        fun post(id: Int): JSObject {
            var result: JSObject? = null
            plugin.showLocalAlert(object : PluginCall(
                handler, "PushAlerts", "post-$id", "showLocalAlert", JSObject().put("notificationId", id)
            ) {
                override fun resolve(data: JSObject) {
                    result = data
                }
            })
            return requireNotNull(result)
        }

        Mockito.mockStatic(NotificationManagerCompat::class.java).use { factories ->
            factories.`when`<NotificationManagerCompat> { NotificationManagerCompat.from(app) }.thenReturn(manager)
            val disabled = post(101)
            assertFalse(disabled.optBoolean("shown", true))
            assertFalse(disabled.has("failure"))
            Mockito.verify(manager, Mockito.never()).notify(Mockito.anyInt(), Mockito.any(Notification::class.java))

            val failed = post(102)
            assertFalse(failed.optBoolean("shown", true))
            assertEquals("post_failed", failed.getString("failure"))

            val shown = post(103)
            assertTrue(shown.optBoolean("shown", false))
            assertFalse(shown.has("failure"))
        }
    }

    @Test
    fun `persisted cold backlog retains the newest 16 actions in order across contexts`() {
        val writerContext = ContextWrapper(app)
        val readerContext = ContextWrapper(app)
        for (id in 1..17) {
            PushAlertsPendingStore.enqueue(
                PushAlertsActionEvent("navigate", "/alerts", "alert_$id", null, null, id.toString()),
                writerContext
            )
        }

        assertEquals((2..17).map { it.toString() }, PushAlertsPendingStore.drainAll(readerContext).map { it.notificationId })
        assertTrue(PushAlertsPendingStore.drainAll(writerContext).isEmpty())
    }

    @Test
    fun `alert ingress keeps bridge listener order and drains each action once`() {
        val queued = ArrayDeque<Runnable>()
        val bridge = Mockito.mock(Bridge::class.java)
        Mockito.`when`(bridge.context).thenReturn(app)
        Mockito.doAnswer { invocation ->
            queued.addLast(invocation.getArgument<Runnable>(0))
            null
        }.`when`(bridge).execute(Mockito.any(Runnable::class.java))
        val plugin = PushAlertsPlugin()
        plugin.setBridge(bridge)
        val handler = Mockito.mock(MessageHandler::class.java)
        val first = mutableListOf<String>()
        val next = mutableListOf<String>()

        fun listener(id: String, delivered: MutableList<String>) = object : PluginCall(
            handler, "PushAlerts", id, "addListener", JSObject().put("eventName", "alertAction")
        ) {
            override fun resolve(data: JSObject) {
                delivered.add(requireNotNull(data.getString("notificationId")))
            }
        }
        fun drainExecutor() {
            while (queued.isNotEmpty()) queued.removeFirst().run()
        }
        fun submit(id: String) {
            PushAlertsPlugin.dispatchOrBufferAction(
                PushAlertsActionEvent("navigate", "/alerts", notificationId = id), app
            )
        }
        fun removeListeners() {
            plugin.removeAllListeners(PluginCall(handler, "PushAlerts", "reset", "removeAllListeners", JSObject()))
        }
        fun destroyPlugin() {
            ReflectionHelpers.callInstanceMethod<Unit>(plugin, "handleOnDestroy")
        }

        plugin.load()
        try {
            bridge.execute { plugin.addListener(listener("first", first)) }
            drainExecutor()

            bridge.execute { removeListeners() }
            submit("during_reset")
            bridge.execute { plugin.addListener(listener("next", next)) }
            drainExecutor()

            for (id in 1..20) submit("live_$id")
            var explicitlyDrained: Int? = null
            bridge.execute {
                plugin.consumePendingAction(object : PluginCall(handler, "PushAlerts", "drain", "consumePendingAction", JSObject()) {
                    override fun resolve(data: JSObject) {
                        explicitlyDrained = data.optJSONArray("actions")?.length()
                    }
                })
            }
            drainExecutor()

            assertEquals(emptyList<String>(), first)
            assertEquals(listOf("during_reset") + (1..20).map { "live_$it" }, next)
            assertEquals(0, explicitlyDrained)

            bridge.execute { removeListeners() }
            drainExecutor()
            val stale = mutableListOf<String>()
            val reloaded = mutableListOf<String>()
            val staleListener = listener("stale", stale)
            bridge.execute { plugin.addListener(staleListener) }
            drainExecutor()

            val handle = Mockito.mock(PluginHandle::class.java)
            Mockito.`when`(handle.instance).thenReturn(plugin)
            ReflectionHelpers.setField(bridge, "plugins", hashMapOf("PushAlerts" to handle))
            ReflectionHelpers.setField(bridge, "savedCalls", hashMapOf("stale" to staleListener))
            Mockito.doCallRealMethod().`when`(bridge).reset()

            submit("before_reload")
            bridge.reset()
            assertTrue(ReflectionHelpers.getField<Map<String, PluginCall>>(bridge, "savedCalls").isEmpty())
            submit("during_reload")
            bridge.execute { plugin.addListener(listener("reloaded", reloaded)) }
            drainExecutor()

            assertEquals(emptyList<String>(), stale)
            val expectedReload = listOf("before_reload", "during_reload")
            assertEquals(expectedReload, reloaded)

            submit("during_destroy")
            destroyPlugin()
            drainExecutor()
            assertEquals(expectedReload, reloaded)
            assertEquals(listOf("during_destroy"), PushAlertsPendingStore.drainAll(app).map { it.notificationId })
        } finally {
            destroyPlugin()
        }
    }

    @Test
    fun `wallet notifications open through a private activity and deliver the selected tap once`() {
        val packageManager = app.packageManager
        val walletLauncher = ComponentName(app, MainActivity::class.java)

        val cold = PushAlertsDisplayRequest(
            notificationId = 2099,
            title = "Margin warning",
            body = "Review your position.",
            route = "/alerts?tab=inbox",
            primaryRoute = "/perps/position/BTC",
            primaryLabel = "Open",
            channelId = "miden_perps_urgent",
            severity = "urgent",
            alertId = "a_cold",
            ruleId = "rule_cold",
            category = "perps"
        )
        val warm = cold.copy(
            notificationId = 2100,
            primaryRoute = "/perps/position/ETH",
            alertId = "a_warm",
            ruleId = "rule_warm"
        )
        val coldNotification = PushAlertsNotifier.buildNotification(app, cold)
        val warmNotification = PushAlertsNotifier.buildNotification(app, warm)

        fun notificationEntry(label: String, pending: PendingIntent): Intent {
            val shadow = Shadows.shadowOf(pending)
            val target = requireNotNull(shadow.savedIntent.component)
            assertNotEquals("$label must use a dedicated notification activity", walletLauncher, target)
            assertTrue("$label must start an activity", shadow.isActivity)
            assertTrue("$label must be immutable", pending.isImmutable)
            assertEquals(app.packageName, pending.creatorPackage)
            assertEquals(app.packageName, target.packageName)
            assertFalse("$label must target a non-exported activity", packageManager.getActivityInfo(target, 0).exported)
            return shadow.savedIntent
        }

        val bodyIntent = notificationEntry("Notification body tap", coldNotification.contentIntent)
        val primaryIntent = notificationEntry("Notification primary tap", warmNotification.actions[0].actionIntent)
        assertEquals(bodyIntent.component, primaryIntent.component)

        val launcherIntent = requireNotNull(packageManager.getLaunchIntentForPackage(app.packageName))
        assertEquals(walletLauncher, launcherIntent.component)
        assertEquals(Intent.ACTION_MAIN, launcherIntent.action)
        assertTrue(launcherIntent.hasCategory(Intent.CATEGORY_LAUNCHER))
        assertTrue("The normal wallet launcher remains exported", packageManager.getActivityInfo(walletLauncher, 0).exported)
        assertTrue(PushAlertsPendingStore.drainAll(app).isEmpty())

        val manager = requireNotNull(app.getSystemService(NotificationManager::class.java))
        manager.notify(cold.notificationId, coldNotification)
        manager.notify(warm.notificationId, warmNotification)
        assertEquals(setOf(cold.notificationId, warm.notificationId), manager.activeNotifications.map { it.id }.toSet())

        fun assertTap(request: PushAlertsDisplayRequest, expectedRoute: String) {
            val event = PushAlertsPendingStore.drainAll(app).single()
            assertEquals("navigate", event.type)
            assertEquals(expectedRoute, event.route)
            assertEquals(request.alertId, event.alertId)
            assertEquals(request.ruleId, event.ruleId)
            assertEquals(request.notificationId.toString(), event.notificationId)
            assertEquals(walletLauncher, Shadows.shadowOf(app).nextStartedActivity?.component)
        }

        val targetClass = Class.forName(requireNotNull(bodyIntent.component).className).asSubclass(Activity::class.java)
        val controller = Robolectric.buildActivity(targetClass, bodyIntent).create()
        try {
            assertTap(cold, cold.route)
            assertEquals(setOf(warm.notificationId), manager.activeNotifications.map { it.id }.toSet())

            controller.newIntent(primaryIntent)
            assertTap(warm, warm.primaryRoute)
            assertTrue(manager.activeNotifications.isEmpty())
        } finally {
            controller.destroy()
        }
        assertTrue(PushAlertsPendingStore.drainAll(app).isEmpty())
    }

    @Test
    fun `ensureChannels and buildNotification preserve localized channel copy and seed missing channels`() {
        val nm = app.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.deleteNotificationChannel("miden_price_alerts")
        nm.deleteNotificationChannel("miden_perps_urgent")
        nm.deleteNotificationChannel("miden_perps_alerts")
        nm.createNotificationChannel(
            NotificationChannel("miden_price_alerts", "Alertas de precio", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Alertas de umbral y movimiento de precios"
                lockscreenVisibility = Notification.VISIBILITY_PRIVATE
                enableVibration(true)
            }
        )
        nm.createNotificationChannel(
            NotificationChannel(
                "miden_perps_urgent",
                "Alertas urgentes de posicion",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Alertas urgentes de margen y liquidacion"
                lockscreenVisibility = Notification.VISIBILITY_PRIVATE
                enableVibration(true)
            }
        )

        PushAlertsNotifier.ensureChannels(app)
        PushAlertsNotifier.buildNotification(
            app,
            PushAlertsDisplayRequest(
                notificationId = 2201,
                title = "Margin warning",
                body = "Review position.",
                route = "/alerts",
                primaryRoute = "/perps",
                primaryLabel = "Open",
                channelId = "miden_perps_urgent",
                severity = "urgent",
                alertId = "a_loc",
                ruleId = "r_loc",
                category = "perps"
            )
        )

        val priceChannel = requireNotNull(nm.getNotificationChannel("miden_price_alerts"))
        assertEquals("Alertas de precio", priceChannel.name.toString())
        assertEquals("Alertas de umbral y movimiento de precios", priceChannel.description)
        val urgentChannel = requireNotNull(nm.getNotificationChannel("miden_perps_urgent"))
        assertEquals("Alertas urgentes de posicion", urgentChannel.name.toString())
        assertEquals("Alertas urgentes de margen y liquidacion", urgentChannel.description)
        val seededPerps = requireNotNull(nm.getNotificationChannel("miden_perps_alerts"))
        assertEquals(Notification.VISIBILITY_PRIVATE, seededPerps.lockscreenVisibility)
    }
}
