package com.miden.wallet

import android.os.Build
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.TIRAMISU])
class PushAlertsNoFcmTokenBridgeTest {
    @Test
    fun `the no-FCM bridge reports the unsupported build synchronously`() {
        val outcomes = mutableListOf<Triple<String?, Boolean, String?>>()
        PushTokenBridge.fetchToken(RuntimeEnvironment.getApplication()) { token, supported, reason ->
            outcomes.add(Triple(token, supported, reason))
        }

        assertEquals(
            listOf(Triple(null, false, "Firebase Cloud Messaging is not configured in this build")),
            outcomes
        )
    }
}
