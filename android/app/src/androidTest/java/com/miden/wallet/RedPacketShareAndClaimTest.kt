package com.miden.wallet

import android.app.Activity
import android.app.Instrumentation.ActivityMonitor
import android.app.Instrumentation.ActivityResult
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import android.util.Base64
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RedPacketShareAndClaimTest {
    private var scenario: ActivityScenario<MainActivity>? = null

    @After
    fun tearDown() {
        scenario?.close()
    }

    private fun buildSampleClaimUrl(): Uri {
        val baos = ByteArrayOutputStream()
        val dos = DataOutputStream(baos)
        // Version 1, flags = testnet(0x20) | previewMeta(0x10) | equalSplit(0x08) | memo(0x04) | feeDust(0x02) = 0x3E
        dos.writeByte(0x01)
        dos.writeByte(0x3E)
        dos.writeByte(0x02) // slotCount = 2
        dos.writeByte(0x00) // slotIndex = 0
        dos.writeInt(120) // createdAtBlock
        dos.writeInt(240) // reclaimHeight
        dos.write(ByteArray(15) { 0x11 }) // senderAccountId
        dos.write(ByteArray(15) { 0x22 }) // faucetId
        dos.write(ByteArray(15) { 0x33 }) // feeDustFaucetId
        dos.writeLong(500L) // feeDustPerSlot
        dos.writeLong(5_000_000L) // equal split per-slot amount (total = 10 USDCx)
        dos.write(ByteArray(16) { idx -> (idx + 1).toByte() }) // keyBytes
        dos.writeByte(6) // previewDecimals
        val symbol = "USDCx".toByteArray(StandardCharsets.UTF_8)
        dos.writeByte(symbol.size)
        dos.write(symbol)
        val memo = "Android Bread Link".toByteArray(StandardCharsets.UTF_8)
        dos.writeByte(memo.size)
        dos.write(memo)
        dos.flush()

        val body = baos.toByteArray()
        var crc = 0xFFFF
        for (b in body) {
            crc = crc xor ((b.toInt() and 0xFF) shl 8)
            for (bit in 0 until 8) {
                crc = if ((crc and 0x8000) != 0) ((crc shl 1) xor 0x1021) and 0xFFFF else (crc shl 1) and 0xFFFF
            }
        }
        dos.writeByte((crc ushr 8) and 0xFF)
        dos.writeByte(crc and 0xFF)
        dos.flush()

        val encoded = Base64.encodeToString(baos.toByteArray(), Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
        return Uri.parse("com.miden.wallet://claim#v=1&p=$encoded")
    }

    @Test
    fun incomingClaimDeepLinkRendersSealedEnvelopeAndMessengerShareBridge() {
        val claimUri = buildSampleClaimUrl()
        val context = ApplicationProvider.getApplicationContext<Context>()
        val launchIntent = Intent(Intent.ACTION_VIEW, claimUri, context, MainActivity::class.java)

        val launched = ActivityScenario.launch<MainActivity>(launchIntent)
        scenario = launched

        assertEquals(Lifecycle.State.RESUMED, launched.state)

        // 1. Wait for Capacitor + WebView + RedPacketClaimPrompt Pre-Onboarding Sealed Envelope
        awaitJavaScriptValue(
            launched,
            "document.readyState === 'complete' && " +
                "typeof window.Capacitor?.nativePromise === 'function' && " +
                "Boolean(document.querySelector('[data-testid=\"sealed-envelope-banner\"]'))"
        ) { it == "true" }

        val bannerTextJson = evaluateJavaScript(
            launched,
            "document.querySelector('[data-testid=\"sealed-envelope-banner\"]')?.textContent ?? ''"
        )
        val bannerText = JSONArray("[$bannerTextJson]").getString(0)
        assertTrue("Expected token amount in sealed banner, got: $bannerText", bannerText.contains("10 USDCx"))
        assertTrue("Expected memo in sealed banner, got: $bannerText", bannerText.contains("Android Bread Link"))
        assertFalse("Discord must never appear", bannerText.lowercase().contains("discord"))

        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val shareFixture = "https://example.invalid/claim#synthetic-fixture"
        val telegramPackage = "org.telegram.messenger"
        lateinit var messengerShare: MessengerSharePlugin
        launched.onActivity { activity ->
            messengerShare = activity.bridge.getPlugin("MessengerShare").instance as MessengerSharePlugin
        }
        val platformTargetAvailability = messengerShare.isTargetAvailable
        val outboundIntent = AtomicReference<Intent>()
        val monitor = object : ActivityMonitor() {
            override fun onStartActivity(intent: Intent): ActivityResult {
                outboundIntent.compareAndSet(null, Intent(intent))
                return ActivityResult(Activity.RESULT_OK, null)
            }
        }
        instrumentation.addMonitor(monitor)
        val bridgeJson = try {
            messengerShare.isTargetAvailable = { packageName, _ -> packageName == telegramPackage }
            evaluateJavaScript(
                launched,
                """
                window.__redPacketBridgeCheck = null;
                (async () => {
                  const share = channel => window.Capacitor.nativePromise('MessengerShare', 'shareToMessenger', {
                    channel,
                    url: ${JSONObject.quote(shareFixture)},
                    text: 'Bread Link'
                  });
                  const discordRes = await share('discord');
                  const whatsappRes = await share('whatsapp');
                  const telegramRes = await share('telegram');
                  window.__redPacketBridgeCheck = { discordRes, whatsappRes, telegramRes };
                })();
                true;
                """.trimIndent()
            )
            val bridgeRaw = awaitJavaScriptValue(launched, "JSON.stringify(window.__redPacketBridgeCheck)") {
                it != "null" && it != "\"null\""
            }
            JSONObject(JSONArray("[$bridgeRaw]").getString(0))
        } finally {
            messengerShare.isTargetAvailable = platformTargetAvailability
            instrumentation.removeMonitor(monitor)
        }
        assertFalse(bridgeJson.getJSONObject("discordRes").getBoolean("opened"))
        assertFalse(bridgeJson.getJSONObject("whatsappRes").getBoolean("opened"))
        assertTrue(bridgeJson.getJSONObject("telegramRes").getBoolean("opened"))
        assertEquals(1, monitor.hits)
        val sharedIntent = requireNotNull(outboundIntent.get())
        assertEquals(Intent.ACTION_SEND, sharedIntent.action)
        assertEquals(telegramPackage, sharedIntent.`package`)
        assertEquals("text/plain", sharedIntent.type)
        assertEquals("Bread Link\n$shareFixture", sharedIntent.getStringExtra(Intent.EXTRA_TEXT))
        assertTrue(MessengerShareLogic.supportedChannels().containsAll(listOf("telegram", "whatsapp", "signal")))
        assertFalse(MessengerShareLogic.supportedChannels().contains("imessage"))
        assertFalse(MessengerShareLogic.supportedChannels().contains("discord"))
        assertMessengerLaunchFailureReturnsUnavailable(launched)
    }

    @Test
    fun messengerLaunchFailureReturnsUnavailable() {
        val launched = ActivityScenario.launch(MainActivity::class.java)
        scenario = launched
        assertMessengerLaunchFailureReturnsUnavailable(launched)
    }

    private fun assertMessengerLaunchFailureReturnsUnavailable(launched: ActivityScenario<MainActivity>) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val failures = listOf(
            ActivityNotFoundException("Test target disappeared"),
            SecurityException("Test target denied launch"),
        )
        for (failure in failures) {
            val monitor = object : ActivityMonitor() {
                override fun onStartActivity(intent: Intent): ActivityResult = throw failure
            }
            instrumentation.addMonitor(monitor)
            try {
                launched.onActivity { activity ->
                    val plugin = MessengerSharePlugin()
                    plugin.setBridge(activity.bridge)
                    plugin.isTargetAvailable = { _, _ -> true }
                    var opened: Boolean? = null
                    val data = JSObject().put("channel", "telegram").put("url", "https://example.invalid")
                    val call = object : PluginCall(null, "MessengerShare", "test", "shareToMessenger", data) {
                        override fun resolve(data: JSObject) {
                            opened = data.getBoolean("opened")
                        }
                    }
                    val result = runCatching { plugin.shareToMessenger(call) }
                    assertTrue("The bridge should handle ${failure.javaClass.simpleName}", result.isSuccess)
                    assertEquals(false, opened)
                }
            } finally {
                instrumentation.removeMonitor(monitor)
            }
        }
    }

    private fun evaluateJavaScript(launched: ActivityScenario<MainActivity>, script: String): String {
        val completed = CountDownLatch(1)
        val result = AtomicReference<String>()
        launched.onActivity { activity ->
            activity.bridge.webView.evaluateJavascript(script) {
                result.set(it)
                completed.countDown()
            }
        }
        assertTrue("WebView did not evaluate JavaScript in time", completed.await(10, TimeUnit.SECONDS))
        return requireNotNull(result.get())
    }

    private fun awaitJavaScriptValue(
        launched: ActivityScenario<MainActivity>,
        script: String,
        ready: (String) -> Boolean
    ): String {
        val deadline = SystemClock.elapsedRealtime() + 30_000L
        do {
            val value = evaluateJavaScript(launched, script)
            if (ready(value)) return value
            Thread.sleep(100)
        } while (SystemClock.elapsedRealtime() < deadline)
        error("WebView did not reach expected state for $script")
    }
}

class RedPacketShareResolver : Activity()
