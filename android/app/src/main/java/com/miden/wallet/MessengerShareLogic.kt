package com.miden.wallet

import java.net.URLEncoder
import java.nio.charset.StandardCharsets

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

    @JvmStatic
    fun buildWebFallbackUrl(channel: String?, url: String, text: String): String? {
        val normalized = channel?.lowercase() ?: return null
        val encodedUrl = URLEncoder.encode(url, StandardCharsets.UTF_8.name())
        val encodedText = URLEncoder.encode(text, StandardCharsets.UTF_8.name())
        return when (normalized) {
            "telegram" -> "https://t.me/share/url?url=$encodedUrl&text=$encodedText"
            "whatsapp" -> "https://wa.me/?text=${URLEncoder.encode(buildShareBody(text, url), StandardCharsets.UTF_8.name())}"
            else -> null
        }
    }
}
