package expo.modules.zibomediaanalysis

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log

/** What the notification shows. `total` 0 = no progress bar yet. */
data class BackgroundWorkContent(
  val title: String,
  val text: String,
  val done: Int = 0,
  val total: Int = 0,
)

/**
 * Keeps library analysis going with the screen off (docs/library-analysis-plan.md, M8).
 *
 * A foreground service with a low-importance progress notification raises the process to
 * foreground-service priority, so it isn't killed and the system is far less likely to take
 * MediaCodec decoders back (what failed items when the screen locked in M0), and it holds a
 * partial wake lock so the CPU keeps running. The work itself still runs in the module's worker
 * pool, driven by JS; this service only holds the device and shows progress.
 *
 * Everything here runs on the main thread ([post]). `startForegroundService` obliges the service
 * to call `startForeground` within a few seconds even if the work ended meanwhile, so [stop]
 * never stops it before that: it clears [wanted], and a service that starts after that goes
 * foreground and stops straight away.
 */
class AnalysisForegroundService : Service() {
  private var wakeLock: PowerManager.WakeLock? = null
  private var foreground = false

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    instance = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      // The notification's Stop button: tell JS to stop the run, then go.
      Log.i(TAG, "Stop pressed in the notification")
      wanted = false
      onStopRequested?.invoke()
      finish()
      return START_NOT_STICKY
    }
    if (!foreground) {
      try {
        goForeground()
      } catch (t: Throwable) {
        // E.g. ForegroundServiceStartNotAllowedException (API 31+, app in the background).
        Log.w(TAG, "startForeground failed: ${t.rootMessage()}")
        finish()
        return START_NOT_STICKY
      }
    }
    if (!wanted) {
      finish()
    } else {
      acquireWakeLock()
      refresh()
    }
    // Not sticky: if the process dies the JS run that drove this is gone too.
    return START_NOT_STICKY
  }

  private fun goForeground() {
    val notification = buildNotification(this, content)
    when {
      Build.VERSION.SDK_INT >= 35 ->
        startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROCESSING)
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ->
        startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
      else -> startForeground(NOTIFICATION_ID, notification)
    }
    foreground = true
  }

  private fun acquireWakeLock() {
    if (wakeLock?.isHeld == true) return
    val power = getSystemService(Context.POWER_SERVICE) as PowerManager
    wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Zibo:LibraryAnalysis").apply {
      setReferenceCounted(false)
      // A safety net only: a run releases it when it ends.
      acquire(WAKE_LOCK_TIMEOUT_MS)
    }
  }

  /** Shows the latest [content], when the notification is up. */
  internal fun refresh() {
    if (!foreground) return
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    manager.notify(NOTIFICATION_ID, buildNotification(this, content))
  }

  internal fun finish() {
    wakeLock?.let { if (it.isHeld) it.release() }
    wakeLock = null
    if (foreground) {
      stopForeground(STOP_FOREGROUND_REMOVE)
      foreground = false
    }
    stopSelf()
  }

  /** API 35+: a dataSync / mediaProcessing service has used its 6 hours for the day. Stop the run. */
  override fun onTimeout(startId: Int, fgsType: Int) {
    Log.w(TAG, "Foreground service time limit reached; stopping the run")
    wanted = false
    onStopRequested?.invoke()
    finish()
  }

  override fun onDestroy() {
    wakeLock?.let { if (it.isHeld) it.release() }
    wakeLock = null
    if (instance === this) instance = null
    super.onDestroy()
  }

  companion object {
    private const val TAG = "ZiboAnalysisService"
    private const val ACTION_STOP = "expo.modules.zibomediaanalysis.STOP_ANALYSIS"
    private const val CHANNEL_ID = "zibo-library-analysis"
    private const val NOTIFICATION_ID = 0x5A1B
    private const val WAKE_LOCK_TIMEOUT_MS = 12L * 60 * 60 * 1000

    private val main = Handler(Looper.getMainLooper())

    // Main thread only.
    private var instance: AnalysisForegroundService? = null

    // Set from the JS thread, read on the main thread.
    @Volatile
    private var wanted = false

    @Volatile
    private var content = BackgroundWorkContent("", "")

    /** Called (main thread) when the user presses Stop, or the system's time limit ends the service. */
    @Volatile
    var onStopRequested: (() -> Unit)? = null

    private fun post(block: () -> Unit) {
      if (Looper.myLooper() == Looper.getMainLooper()) block() else main.post(block)
    }

    /**
     * Starts the service (or keeps it) with [initial] in its notification. Returns false when the
     * system refused to start it; the caller then works without it.
     */
    fun start(context: Context, initial: BackgroundWorkContent): Boolean {
      val app = context.applicationContext
      val intent = Intent(app, AnalysisForegroundService::class.java)
      // Before the start, so onStartCommand (main thread) already sees them.
      content = initial
      wanted = true
      return try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) app.startForegroundService(intent) else app.startService(intent)
        true
      } catch (t: Throwable) {
        Log.w(TAG, "Could not start the analysis service: ${t.rootMessage()}")
        wanted = false
        false
      }
    }

    fun update(next: BackgroundWorkContent) {
      content = next
      post { if (wanted) instance?.refresh() }
    }

    fun stop() {
      wanted = false
      // A start that came in meanwhile wins.
      post { if (!wanted) instance?.finish() }
    }

    private fun buildNotification(context: Context, content: BackgroundWorkContent): Notification {
      val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (manager.getNotificationChannel(CHANNEL_ID) == null) {
          manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Library analysis", NotificationManager.IMPORTANCE_LOW).apply {
              description = "Shows progress while the library is analysed in the background"
              setShowBadge(false)
            },
          )
        }
        Notification.Builder(context, CHANNEL_ID)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context).setPriority(Notification.PRIORITY_LOW)
      }
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      val open = context.packageManager.getLaunchIntentForPackage(context.packageName)?.let {
        PendingIntent.getActivity(context, 0, it, flags)
      }
      val stop = PendingIntent.getService(
        context,
        1,
        Intent(context, AnalysisForegroundService::class.java).setAction(ACTION_STOP),
        flags,
      )
      builder
        .setSmallIcon(R.drawable.zibo_analysis_notification)
        .setContentTitle(content.title)
        .setContentText(content.text)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setShowWhen(false)
        .setCategory(Notification.CATEGORY_PROGRESS)
        .setProgress(content.total.coerceAtLeast(0), content.done.coerceIn(0, content.total.coerceAtLeast(0)), content.total <= 0)
        .addAction(Notification.Action.Builder(null, "Stop", stop).build())
      if (open != null) builder.setContentIntent(open)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
      }
      return builder.build()
    }
  }
}
