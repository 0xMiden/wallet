package com.miden.wallet

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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
    fun `keeps the original link in the local share message`() {
        val claimUrl = "https://example.invalid/claim#synthetic-fixture"
        assertEquals(claimUrl, MessengerShareLogic.buildShareBody("", claimUrl))
        assertEquals("Hi\n$claimUrl", MessengerShareLogic.buildShareBody("Hi", claimUrl))
    }
}
