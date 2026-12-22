package com.miden.wallet

import android.content.Context

object PushTokenBridge {
    fun fetchToken(
        @Suppress("UNUSED_PARAMETER") context: Context,
        callback: (token: String?, supported: Boolean, reason: String?) -> Unit
    ) {
        callback(null, false, "Firebase Cloud Messaging is not configured in this build")
    }
}
