package com.miden.wallet

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MessengerShareLogicTest {
    @Test
    fun `maps supported messenger channels and excludes unsupported ones like discord`() {
        assertEquals("org.telegram.messenger", MessengerShareLogic.targetPackage("telegram"))
        assertEquals("com.whatsapp", MessengerShareLogic.targetPackage("WhatsApp"))
        assertEquals("org.thoughtcrime.securesms", MessengerShareLogic.targetPackage("signal"))
        assertNull(MessengerShareLogic.targetPackage("discord"))
        assertNull(MessengerShareLogic.targetPackage(null))
        assertFalse(MessengerShareLogic.supportedChannels().contains("discord"))
        assertFalse(MessengerShareLogic.supportedChannels().contains("imessage"))
    }

    @Test
    fun `builds web share fallbacks for telegram and whatsapp only`() {
        val claimUrl = "https://bread.miden.xyz/claim#v=1&p=abc123"
        val tg = MessengerShareLogic.buildWebFallbackUrl("telegram", claimUrl, "Gift")!!
        assertTrue(tg.startsWith("https://t.me/share/url?url="))
        assertTrue(tg.contains("https%3A%2F%2Fbread.miden.xyz%2Fclaim%23v%3D1%26p%3Dabc123"))

        val wa = MessengerShareLogic.buildWebFallbackUrl("whatsapp", claimUrl, "Gift")!!
        assertTrue(wa.startsWith("https://wa.me/?text="))

        assertNull(MessengerShareLogic.buildWebFallbackUrl("signal", claimUrl, "Gift"))
        assertNull(MessengerShareLogic.buildWebFallbackUrl("discord", claimUrl, "Gift"))
        assertEquals(claimUrl, MessengerShareLogic.buildShareBody("", claimUrl))
        assertEquals("Hi\n$claimUrl", MessengerShareLogic.buildShareBody("Hi", claimUrl))
    }
}
