package com.miden.wallet

import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "MessengerShare")
class MessengerSharePlugin : Plugin() {
    @Volatile
    internal var isTargetAvailable: (String, Intent) -> Boolean = { packageName, intent ->
        val pm = context.packageManager
        isPackageInstalled(pm, packageName) && intent.resolveActivity(pm) != null
    }

    @PluginMethod
    fun shareToMessenger(call: PluginCall) {
        val channel = call.getString("channel")
        val url = call.getString("url")
        val text = call.getString("text") ?: ""
        if (channel.isNullOrBlank() || url.isNullOrBlank()) {
            call.reject("Missing channel or url")
            return
        }

        val targetPackage = MessengerShareLogic.targetPackage(channel)
        if (targetPackage == null) {
            call.resolve(JSObject().put("opened", false))
            return
        }

        val body = MessengerShareLogic.buildShareBody(text, url)
        val targeted = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            setPackage(targetPackage)
            putExtra(Intent.EXTRA_TEXT, body)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (!isTargetAvailable(targetPackage, targeted)) {
            call.resolve(JSObject().put("opened", false))
            return
        }

        val opened = try {
            context.startActivity(targeted)
            true
        } catch (_: ActivityNotFoundException) {
            false
        } catch (_: SecurityException) {
            false
        }
        call.resolve(JSObject().put("opened", opened))
    }

    private fun isPackageInstalled(pm: PackageManager, packageName: String): Boolean =
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(packageName, 0)
            }
            true
        } catch (_: PackageManager.NameNotFoundException) {
            false
        }
}
