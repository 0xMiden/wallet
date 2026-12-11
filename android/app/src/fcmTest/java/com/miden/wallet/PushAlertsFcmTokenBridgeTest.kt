package com.miden.wallet

import android.os.Build
import android.os.Looper
import com.google.android.gms.tasks.TaskCompletionSource
import com.google.firebase.messaging.FirebaseMessaging
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.Mockito
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.TIRAMISU])
class PushAlertsFcmTokenBridgeTest {
    @Test
    fun `the configured bridge reports deferred token success and failure`() {
        val messaging = Mockito.mock(FirebaseMessaging::class.java)
        val success = TaskCompletionSource<String>()
        val failure = TaskCompletionSource<String>()
        Mockito.`when`(messaging.token).thenReturn(success.task, failure.task)

        Mockito.mockStatic(FirebaseMessaging::class.java).use { firebase ->
            firebase.`when`<FirebaseMessaging> { FirebaseMessaging.getInstance() }.thenReturn(messaging)
            val outcomes = mutableListOf<Triple<String?, Boolean, String?>>()
            repeat(2) {
                PushTokenBridge.fetchToken(RuntimeEnvironment.getApplication()) { token, supported, reason ->
                    outcomes.add(Triple(token, supported, reason))
                }
            }

            assertTrue(outcomes.isEmpty())
            success.setResult("fixture-token")
            failure.setException(IllegalStateException("fixture token error"))
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertEquals(
                listOf(Triple("fixture-token", true, null), Triple(null, false, "fixture token error")),
                outcomes
            )
        }
    }
}
