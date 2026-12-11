package com.miden.wallet

/// Pure share-routing logic for Level-1 messenger sharing (Telegram, WhatsApp, Signal),
/// kept framework-free so it runs under plain JUnit tests.
object MessengerShareLogic {
    private val PACKAGE_BY_CHANNEL = mapOf(
        "telegram" to "org.telegram.messenger",
        "whatsapp" to "com.whatsapp",
        "signal" to "org.thoughtcrime.securesms",
    )

    @JvmStatic
    fun supportedChannels(): Set<String> = PACKAGE_BY_CHANNEL.keys

    @JvmStatic
    fun targetPackage(channel: String?): String? =
        if (channel == null) null else PACKAGE_BY_CHANNEL[channel.lowercase()]

    @JvmStatic
    fun buildShareBody(text: String, url: String): String =
        if (text.isBlank()) url else "$text\n$url"
}
