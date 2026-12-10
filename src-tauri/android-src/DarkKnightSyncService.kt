package com.darkknight.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.app.job.JobParameters
import android.app.job.JobService
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

/**
 * Foreground `dataSync` service displaying low-importance silent progress while DarkKnight
 * executes background Wi-Fi library sync.
 */
class DarkKnightSyncService : Service() {
    companion object {
        private const val TAG = "DarkKnightSyncSvc"
        const val CHANNEL_ID = "darkknight_wifi_sync"
        const val CHANNEL_NAME = "Wi-Fi Background Sync"
        const val NOTIF_ID = 8602

        const val EXTRA_TITLE = "dk_sync_title"
        const val EXTRA_DETAIL = "dk_sync_detail"
        const val EXTRA_PROGRESS = "dk_sync_progress"
        const val EXTRA_MAX = "dk_sync_max"

        @Volatile
        var isRunning: Boolean = false
            private set

        fun ensureNotificationChannel(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            val channel = NotificationChannel(
                CHANNEL_ID,
                CHANNEL_NAME,
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Background photo sync progress over unmetered Wi-Fi"
                setShowBadge(false)
                enableVibration(false)
                setSound(null, null)
            }
            nm.createNotificationChannel(channel)
        }

        fun buildNotification(
            context: Context,
            title: String,
            detail: String,
            progress: Int,
            max: Int,
        ): Notification {
            val tapIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val pendingIntent = PendingIntent.getActivity(
                context,
                0,
                tapIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val safeMax = max.coerceAtLeast(0)
            val safeProgress = if (safeMax > 0) progress.coerceIn(0, safeMax) else 0
            val indeterminate = safeMax <= 0

            return NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title.ifBlank { "DarkKnight Wi-Fi Sync" })
                .setContentText(detail.ifBlank { "Syncing photo library over Wi-Fi…" })
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setCategory(NotificationCompat.CATEGORY_PROGRESS)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(pendingIntent)
                .setProgress(safeMax, safeProgress, indeterminate)
                .build()
        }

        fun updateProgress(
            context: Context,
            title: String,
            detail: String,
            progress: Int,
            max: Int,
        ) {
            if (!isRunning) return
            try {
                ensureNotificationChannel(context)
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
                nm.notify(NOTIF_ID, buildNotification(context, title, detail, progress, max))
            } catch (e: Exception) {
                Log.w(TAG, "updateProgress notification failed: ${e.message}")
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val title = intent?.getStringExtra(EXTRA_TITLE) ?: "DarkKnight Wi-Fi Sync"
        val detail = intent?.getStringExtra(EXTRA_DETAIL) ?: "Syncing photo library over Wi-Fi…"
        val progress = intent?.getIntExtra(EXTRA_PROGRESS, 0) ?: 0
        val max = intent?.getIntExtra(EXTRA_MAX, 0) ?: 0

        ensureNotificationChannel(this)
        val notification = buildNotification(this, title, detail, progress, max)

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceCompat.startForeground(
                    this,
                    NOTIF_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
            } else {
                startForeground(NOTIF_ID, notification)
            }
            isRunning = true
        } catch (e: Exception) {
            Log.w(TAG, "Failed to enter foreground dataSync service: ${e.message}")
            isRunning = false
            stopSelf(startId)
        }

        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // Android 15+ (API 35+) dataSync foreground service limit — stop cleanly to avoid system crash
        Log.w(TAG, "dataSync foreground service timeout reached; stopping cleanly")
        isRunning = false
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        stopSelf(startId)
    }

    override fun onDestroy() {
        isRunning = false
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}

/**
 * Periodic unmetered Wi-Fi JobService scheduled by `AndroidWifiSyncManager`.
 * Wakes DarkKnight's WebView sync loop if attached and immediately finishes cleanly.
 */
class DarkKnightWifiJobService : JobService() {
    override fun onStartJob(params: JobParameters?): Boolean {
        try {
            AndroidWifiSyncManager.onScheduledWifiJobWake()
        } catch (e: Exception) {
            Log.w("DarkKnightWifiJob", "onScheduledWifiJobWake error: ${e.message}")
        } finally {
            try {
                jobFinished(params, false)
            } catch (_: Exception) {
            }
        }
        return false
    }

    override fun onStopJob(params: JobParameters?): Boolean = false
}
