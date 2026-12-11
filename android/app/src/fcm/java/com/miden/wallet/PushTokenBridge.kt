package com.miden.wallet

import android.content.Context
import com.google.firebase.messaging.FirebaseMessaging

object PushTokenBridge {
    fun fetchToken(
        @Suppress("UNUSED_PARAMETER") context: Context,
        callback: (token: String?, supported: Boolean, reason: String?) -> Unit
    ) {
        try {
            FirebaseMessaging.getInstance().token
                .addOnSuccessListener { token ->
                    if (!token.isNullOrEmpty()) {
                        callback(token, true, null)
                    } else {
                        callback(null, false, "Empty FCM token returned")
                    }
                }
                .addOnFailureListener { err ->
                    callback(null, false, err.localizedMessage ?: "Failed to fetch FCM token")
                }
        } catch (err: Throwable) {
            callback(null, false, err.localizedMessage ?: "FirebaseMessaging unavailable")
        }
    }
}
