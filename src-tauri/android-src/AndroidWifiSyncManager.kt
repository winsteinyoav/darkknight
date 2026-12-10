package com.darkknight.app

import android.Manifest
import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Live Unmetered Wi-Fi & Power monitor, Foreground Sync launcher, and JobScheduler controller
 * for DarkKnight (`window.DarkKnightWifiSync`).
 *
 * Capabilities:
 * - Detects unmetered Wi-Fi / Ethernet including VPN-over-Wi-Fi so remote VPN users on Wi-Fi
 *   still trigger automatic background sync.
 * - Pushes `window.__DK_ANDROID_NETWORK__` and `dk-android-network-change` on every state change,
 *   and `dk-android-wifi-sync-trigger` on non-Wi-Fi -> unmetered Wi-Fi transitions or JobScheduler wake.
 * - Starts/updates/stops `DarkKnightSyncService` (`dataSync` foreground service) safely on Android 7-17.
 */
class AndroidWifiSyncManager(
    private val activity: MainActivity,
) {
    companion object {
        private const val TAG = "DarkKnightWifiSync"
        const val WIFI_SYNC_JOB_ID = 8601

        @Volatile
        private var activeManagerRef: WeakReference<AndroidWifiSyncManager>? = null

        /**
         * Invoked by `DarkKnightWifiJobService.onStartJob` when Android wakes the periodic
         * unmetered Wi-Fi job. Dispatches `dk-android-wifi-sync-trigger` to the live WebView if attached.
         */
        fun onScheduledWifiJobWake() {
            val mgr = activeManagerRef?.get() ?: return
            mgr.refreshAndPushState(forcePush = true)
            mgr.dispatchWifiSyncTrigger("job-scheduler")
        }
    }

    private data class NetworkState(
        val isOnline: Boolean,
        val isUnmeteredWifi: Boolean,
        val isMetered: Boolean,
        val transport: String,
        val isCharging: Boolean,
    ) {
        fun toJson(): JSONObject = JSONObject()
            .put("isOnline", isOnline)
            .put("isUnmeteredWifi", isUnmeteredWifi)
            .put("isMetered", isMetered)
            .put("transport", transport)
            .put("isCharging", isCharging)
    }

    private val stateLock = Any()
    private val callbackRegistered = AtomicBoolean(false)

    @Volatile
    private var webViewRef: WebView? = null

    @Volatile
    private var lastState: NetworkState? = null

    @Volatile
    private var wasUnmeteredWifi: Boolean = false

    private val connectivityManager: ConnectivityManager? by lazy {
        activity.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            refreshAndPushState()
        }

        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            refreshAndPushState(overrideCaps = networkCapabilities)
        }

        override fun onLost(network: Network) {
            refreshAndPushState()
        }
    }

    fun attachWebView(webView: WebView) {
        webViewRef = webView
        activeManagerRef = WeakReference(this)
        registerNetworkMonitorIfNeeded()
        // Initialize baseline state without firing a spurious transition trigger, then push to WebView
        val initial = computeNetworkState()
        synchronized(stateLock) {
            lastState = initial
            wasUnmeteredWifi = initial.isUnmeteredWifi
        }
        pushNetworkStateToWebView(initial)
    }

    fun pushInitialNetworkState() {
        val current = computeNetworkState()
        synchronized(stateLock) {
            lastState = current
            wasUnmeteredWifi = current.isUnmeteredWifi
        }
        pushNetworkStateToWebView(current)
    }

    fun destroy() {
        if (callbackRegistered.compareAndSet(true, false)) {
            try {
                connectivityManager?.unregisterNetworkCallback(networkCallback)
            } catch (e: Exception) {
                Log.w(TAG, "unregisterNetworkCallback ignored: ${e.message}")
            }
        }
        if (activeManagerRef?.get() === this) {
            activeManagerRef = null
        }
        webViewRef = null
    }

    // -------------------------------------------------------------------------
    // Exposed @JavascriptInterface API (`window.DarkKnightWifiSync`)
    // -------------------------------------------------------------------------

    @JavascriptInterface
    fun getNetworkState(): String {
        val current = computeNetworkState()
        synchronized(stateLock) {
            lastState = current
        }
        return current.toJson().toString()
    }

    @JavascriptInterface
    fun startForegroundSync(title: String, detail: String, progress: Int, max: Int): String {
        return try {
            val intent = Intent(activity, DarkKnightSyncService::class.java).apply {
                putExtra(DarkKnightSyncService.EXTRA_TITLE, title)
                putExtra(DarkKnightSyncService.EXTRA_DETAIL, detail)
                putExtra(DarkKnightSyncService.EXTRA_PROGRESS, progress)
                putExtra(DarkKnightSyncService.EXTRA_MAX, max)
            }
            ContextCompat.startForegroundService(activity, intent)
            JSONObject()
                .put("ok", true)
                .put("active", true)
                .toString()
        } catch (e: SecurityException) {
            Log.w(TAG, "Foreground sync denied by SecurityException: ${e.message}")
            JSONObject()
                .put("ok", true)
                .put("active", false)
                .put("warning", "Foreground notification permission restricted: ${e.message}")
                .toString()
        } catch (e: Exception) {
            // Catches ForegroundServiceStartNotAllowedException (API 31+) & IllegalStateException cleanly
            Log.w(TAG, "Foreground sync start unavailable (${e.javaClass.simpleName}): ${e.message}")
            JSONObject()
                .put("ok", true)
                .put("active", false)
                .put("warning", "Foreground service restricted by OS (${e.javaClass.simpleName}): ${e.message}")
                .toString()
        }
    }

    @JavascriptInterface
    fun updateForegroundSync(title: String, detail: String, progress: Int, max: Int) {
        try {
            if (DarkKnightSyncService.isRunning) {
                DarkKnightSyncService.updateProgress(activity, title, detail, progress, max)
            }
        } catch (e: Exception) {
            Log.w(TAG, "updateForegroundSync ignored: ${e.message}")
        }
    }

    @JavascriptInterface
    fun stopForegroundSync() {
        try {
            activity.stopService(Intent(activity, DarkKnightSyncService::class.java))
        } catch (e: Exception) {
            Log.w(TAG, "stopForegroundSync ignored: ${e.message}")
        }
    }

    @JavascriptInterface
    fun scheduleUnmeteredWifiSync(enabled: Boolean, intervalMinutes: Int): String {
        return try {
            val scheduler = activity.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler
                ?: return JSONObject()
                    .put("ok", false)
                    .put("scheduled", false)
                    .put("error", "JobScheduler service unavailable")
                    .toString()

            if (!enabled) {
                scheduler.cancel(WIFI_SYNC_JOB_ID)
                return JSONObject()
                    .put("ok", true)
                    .put("scheduled", false)
                    .toString()
            }

            val safeMinutes = maxOf(15, intervalMinutes)
            val component = ComponentName(activity, DarkKnightWifiJobService::class.java)
            val builder = JobInfo.Builder(WIFI_SYNC_JOB_ID, component)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_UNMETERED)
                .setPeriodic(safeMinutes * 60_000L)

            val hasBootPerm = ContextCompat.checkSelfPermission(
                activity,
                Manifest.permission.RECEIVE_BOOT_COMPLETED
            ) == PackageManager.PERMISSION_GRANTED
            if (hasBootPerm) {
                builder.setPersisted(true)
            }

            val result = scheduler.schedule(builder.build())
            val ok = result == JobScheduler.RESULT_SUCCESS
            JSONObject()
                .put("ok", ok)
                .put("scheduled", ok)
                .put("intervalMinutes", safeMinutes)
                .toString()
        } catch (e: Exception) {
            Log.w(TAG, "scheduleUnmeteredWifiSync failed: ${e.message}")
            JSONObject()
                .put("ok", false)
                .put("scheduled", false)
                .put("error", "Failed to schedule Wi-Fi sync job: ${e.message}")
                .toString()
        }
    }

    // -------------------------------------------------------------------------
    // Internal Network & Battery State Inspection
    // -------------------------------------------------------------------------

    private fun registerNetworkMonitorIfNeeded() {
        if (!callbackRegistered.compareAndSet(false, true)) return
        try {
            val cm = connectivityManager
            if (cm == null) {
                callbackRegistered.set(false)
                return
            }
            cm.registerDefaultNetworkCallback(networkCallback)
        } catch (e: Exception) {
            callbackRegistered.set(false)
            Log.w(TAG, "registerDefaultNetworkCallback failed: ${e.message}")
        }
    }

    private fun refreshAndPushState(
        overrideCaps: NetworkCapabilities? = null,
        forcePush: Boolean = false,
    ) {
        val current = computeNetworkState(overrideCaps)
        val shouldPush: Boolean
        val becameUnmeteredWifi: Boolean
        synchronized(stateLock) {
            shouldPush = forcePush || lastState != current
            becameUnmeteredWifi = !wasUnmeteredWifi && current.isUnmeteredWifi
            lastState = current
            wasUnmeteredWifi = current.isUnmeteredWifi
        }
        if (shouldPush) {
            pushNetworkStateToWebView(current)
        }
        if (becameUnmeteredWifi) {
            dispatchWifiSyncTrigger("wifi-connected")
        }
    }

    @Suppress("DEPRECATION")
    private fun computeNetworkState(overrideCaps: NetworkCapabilities? = null): NetworkState {
        val isCharging = readIsCharging()
        val cm = connectivityManager
            ?: return NetworkState(
                isOnline = false,
                isUnmeteredWifi = false,
                isMetered = true,
                transport = "none",
                isCharging = isCharging,
            )

        val caps = try {
            overrideCaps ?: cm.activeNetwork?.let { cm.getNetworkCapabilities(it) }
        } catch (_: Exception) {
            null
        }

        if (caps == null) {
            return NetworkState(
                isOnline = false,
                isUnmeteredWifi = false,
                isMetered = true,
                transport = "none",
                isCharging = isCharging,
            )
        }

        val hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        val hasValidated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        val isCaptivePortal = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL)
        val hasVpn = caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
        val isOnline = hasInternet && (hasValidated || hasVpn || (isEmulatorDevice() && !isCaptivePortal))

        var hasWifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
        var hasEthernet = caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
        var hasCellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
        var capNotMetered = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)

        // VPN-over-Wi-Fi fallback: on some Android APIs / VPN apps, activeNetwork only lists
        // TRANSPORT_VPN without copying underlying TRANSPORT_WIFI. Inspect active networks safely.
        if (hasVpn && !hasWifi && !hasEthernet && !hasCellular) {
            try {
                for (net in cm.allNetworks) {
                    val c = cm.getNetworkCapabilities(net) ?: continue
                    if (c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
                    if (!c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) continue
                    if (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                        hasWifi = true
                        if (c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)) {
                            capNotMetered = true
                        }
                    } else if (c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) {
                        hasEthernet = true
                        if (c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)) {
                            capNotMetered = true
                        }
                    } else if (c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
                        hasCellular = true
                    }
                }
            } catch (_: Exception) {
            }
        }

        val cmMetered = try {
            cm.isActiveNetworkMetered
        } catch (_: Exception) {
            !capNotMetered
        }
        val isMetered = !capNotMetered || cmMetered
        val isUnmeteredWifi = isOnline && (hasWifi || hasEthernet) && !isMetered

        val transport = when {
            !isOnline -> "none"
            hasWifi -> "wifi"
            hasEthernet -> "ethernet"
            hasCellular -> "cellular"
            hasVpn -> "vpn"
            else -> "none"
        }

        return NetworkState(
            isOnline = isOnline,
            isUnmeteredWifi = isUnmeteredWifi,
            isMetered = isMetered,
            transport = transport,
            isCharging = isCharging,
        )
    }

    private fun readIsCharging(): Boolean {
        return try {
            val batteryIntent = activity.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val status = batteryIntent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
            status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        } catch (_: Exception) {
            false
        }
    }

    private fun isEmulatorDevice(): Boolean {
        val fp = Build.FINGERPRINT ?: ""
        val model = Build.MODEL ?: ""
        val hw = Build.HARDWARE ?: ""
        return fp.contains("generic", ignoreCase = true) ||
            fp.contains("emulator", ignoreCase = true) ||
            model.contains("Emulator", ignoreCase = true) ||
            model.contains("Android SDK built for", ignoreCase = true) ||
            hw.contains("ranchu", ignoreCase = true) ||
            hw.contains("goldfish", ignoreCase = true)
    }

    private fun pushNetworkStateToWebView(state: NetworkState) {
        val wv = webViewRef ?: return
        val safeJson = JSONObject.quote(state.toJson().toString())
        val script = """
            (function(){
              try {
                var st = JSON.parse($safeJson);
                window.__DK_ANDROID_NETWORK__ = st;
                window.dispatchEvent(new CustomEvent('dk-android-network-change', { detail: st }));
              } catch(e) {}
            })();
        """.trimIndent()
        activity.runOnUiThread {
            try {
                wv.evaluateJavascript(script, null)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to push network state to WebView: ${e.message}")
            }
        }
    }

    private fun dispatchWifiSyncTrigger(reason: String) {
        val wv = webViewRef ?: return
        val safeReason = JSONObject.quote(reason)
        val script = """
            (function(){
              try {
                window.dispatchEvent(new CustomEvent('dk-android-wifi-sync-trigger', { detail: { reason: $safeReason } }));
              } catch(e) {}
            })();
        """.trimIndent()
        activity.runOnUiThread {
            try {
                wv.evaluateJavascript(script, null)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to dispatch wifi sync trigger ($reason): ${e.message}")
            }
        }
    }
}
