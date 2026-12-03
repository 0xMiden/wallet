package com.miden.wallet

import android.content.ContextWrapper
import android.content.Intent
import com.getcapacitor.Bridge
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.Mockito
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class WalletPaymentsPluginTest {
    private val startedIntents = mutableListOf<Intent>()
    private val context = object : ContextWrapper(RuntimeEnvironment.getApplication()) {
        override fun startActivity(intent: Intent) {
            startedIntents.add(intent)
        }
    }
    private val plugin = WalletPaymentsPlugin().apply {
        val bridge = Mockito.mock(Bridge::class.java)
        Mockito.`when`(bridge.context).thenReturn(this@WalletPaymentsPluginTest.context)
        setBridge(bridge)
    }
    private val futureDeadline = maxOf(System.currentTimeMillis(), 1_800_000_000_000L) + 60_000

    @Test
    fun opensSelectedWalletBeforeWholeMillisecondDeadline() {
        val data = JSObject("""{"wallet":"metamask","url":"metamask://send","deadline":$futureDeadline}""")
        assertTrue(data.get("deadline") is Long)

        assertTrue("A future whole-millisecond deadline should open the wallet", open(data))

        val intent = startedIntents.single()
        assertEquals("io.metamask", intent.`package`)
        assertEquals("metamask://send", intent.dataString)
    }

    @Test
    fun opensSelectedWalletBeforeFractionalMillisecondDeadline() {
        val data = JSObject("""{"wallet":"metamask","url":"metamask://send","deadline":$futureDeadline.5}""")

        assertTrue(open(data))
    }

    @Test
    fun rejectsMissingNonnumericOrExpiredDeadlinesAndUnapprovedTargets() {
        val expired = System.currentTimeMillis() - 1.5
        val payloads = listOf(
            """{"wallet":"metamask","url":"metamask://send"}""",
            """{"wallet":"metamask","url":"metamask://send","deadline":null}""",
            """{"wallet":"metamask","url":"metamask://send","deadline":"$futureDeadline"}""",
            """{"wallet":"metamask","url":"metamask://send","deadline":$expired}""",
            """{"wallet":"metamask","url":"trust://send","deadline":$futureDeadline.5}""",
            """{"wallet":"unknown","url":"metamask://send","deadline":$futureDeadline.5}"""
        )

        payloads.forEach { assertFalse(it, open(JSObject(it))) }
        assertTrue(startedIntents.isEmpty())
    }

    private fun open(data: JSObject): Boolean {
        lateinit var response: JSObject
        val call = object : PluginCall(null, "WalletPayments", "fixture", "open", data) {
            override fun resolve(result: JSObject) {
                response = result
            }
        }
        plugin.open(call)
        return response.getBoolean("opened")
    }
}
