package com.miden.wallet

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "MessengerShare")
class MessengerSharePlugin : Plugin() {
    @PluginMethod
    fun detectInstalledApps(call: PluginCall) {
        val pm = context.packageManager
        val result = JSObject()
        result.put("imessage", false)
        for (channel in MessengerShareLogic.supportedChannels()) {
            val pkg = MessengerShareLogic.targetPackage(channel)
            result.put(channel, pkg != null && isPackageInstalled(pm, pkg))
        }
        call.resolve(result)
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
        val pm = context.packageManager
        if (isPackageInstalled(pm, targetPackage)) {
            val targeted = Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                setPackage(targetPackage)
                putExtra(Intent.EXTRA_TEXT, body)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (targeted.resolveActivity(pm) != null) {
                context.startActivity(targeted)
                call.resolve(JSObject().put("opened", true))
                return
            }
        }

        val fallbackUrl = MessengerShareLogic.buildWebFallbackUrl(channel, url, text)
        if (fallbackUrl != null) {
            val browserIntent = Intent(Intent.ACTION_VIEW, Uri.parse(fallbackUrl)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (browserIntent.resolveActivity(pm) != null) {
                context.startActivity(browserIntent)
                call.resolve(JSObject().put("opened", true))
                return
            }
        }

        call.resolve(JSObject().put("opened", false))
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
