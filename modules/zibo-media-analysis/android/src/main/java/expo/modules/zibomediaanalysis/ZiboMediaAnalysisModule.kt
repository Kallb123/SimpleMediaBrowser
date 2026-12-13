package expo.modules.zibomediaanalysis

import android.content.Context
import android.util.Log
import android.view.WindowManager
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * `ZiboMediaAnalysis`: the native half of index.ts (docs/library-analysis-plan.md, M1).
 *
 * Threading: Expo's default AsyncFunction queue is shared by every module, and these calls can run
 * for minutes (a full-track loudness pass), so every function is declared with a `Promise`
 * parameter and does its work on this module's own worker pool; the JS thread and the main
 * thread are never blocked. `cancel()` is a plain synchronous function so it can run while an
 * async call is in flight.
 *
 * Errors: expected failures (unreadable file, decoder error, ...) are part of the result objects.
 * A promise only rejects for cancellation (`ERR_CANCELLED`), an unavailable FFmpeg meter
 * (`ERR_FFMPEG_UNAVAILABLE`) or an unexpected exception (`ERR_ZIBO_ANALYSIS`).
 */
class ZiboMediaAnalysisModule : Module() {
  private val cancelToken = CancelToken()

  /** The headless JS task that keeps JS timers running during a held run (main thread only). */
  private var headlessTaskId: Int? = null

  private val executor: ExecutorService by lazy {
    Executors.newCachedThreadPool { runnable ->
      Thread(runnable, "ZiboMediaAnalysis").apply { isDaemon = true }
    }
  }

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  /**
   * Runs [body] on the worker pool and settles [promise] with its result. The cancel flag is
   * reset here, on the calling thread, so a `cancel()` that arrives after this call returns can
   * never be swallowed by the reset.
   */
  private fun runAsync(promise: Promise, resetCancel: Boolean = true, body: () -> Any?) {
    if (resetCancel) cancelToken.reset()
    executor.execute {
      try {
        promise.resolve(body())
      } catch (e: AnalysisCancelledException) {
        promise.reject(CodedException("ERR_CANCELLED", "Analysis cancelled", e))
      } catch (e: CodedException) {
        promise.reject(e)
      } catch (t: Throwable) {
        Log.e(TAG, "unexpected failure", t)
        promise.reject(CodedException("ERR_ZIBO_ANALYSIS", t.rootMessage(), t))
      }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("ZiboMediaAnalysis")

    Events(BACKGROUND_STOP_EVENT)

    OnCreate {
      AnalysisForegroundService.onStopRequested = { sendEvent(BACKGROUND_STOP_EVENT, emptyMap<String, Any>()) }
    }

    OnDestroy {
      cancelToken.cancel()
      executor.shutdownNow()
      AnalysisForegroundService.onStopRequested = null
      AnalysisForegroundService.stop()
    }

    AsyncFunction("deviceProfile") { promise: Promise ->
      runAsync(promise, resetCancel = false) {
        DeviceProfileBuilder.build(context, FfmpegMeterLoader.available)
      }
    }

    AsyncFunction("probe") { uri: String, promise: Promise ->
      runAsync(promise) {
        MediaProbe(context, cancelToken).probe(uri)
      }
    }

    AsyncFunction("fileStat") { uri: String, promise: Promise ->
      runAsync(promise, resetCancel = false) {
        MediaProbe(context, cancelToken).stat(uri)
      }
    }

    AsyncFunction("checkSupport") { tracks: List<Map<String, Any?>>, promise: Promise ->
      runAsync(promise) {
        SupportChecker(context, MediaProbe(context, cancelToken)).checkFacts(tracks)
      }
    }

    AsyncFunction("checkSupportLive") { uri: String, tracks: List<Map<String, Any?>>, promise: Promise ->
      runAsync(promise) {
        SupportChecker(context, MediaProbe(context, cancelToken)).checkLive(uri, tracks)
      }
    }

    AsyncFunction("decodeTest") { uri: String, options: Map<String, Any?>, promise: Promise ->
      runAsync(promise) {
        DecodeTester(context, cancelToken).run(uri, options)
      }
    }

    AsyncFunction("measureLoudness") { uri: String, options: Map<String, Any?>, promise: Promise ->
      runAsync(promise) {
        LoudnessMeter(context, cancelToken).measure(
          uri,
          audioTrackOf(options) ?: 0,
          windowsOf(options),
          truePeakOf(options),
        )
      }
    }

    AsyncFunction("measureLoudnessFfmpeg") { uri: String, options: Map<String, Any?>, promise: Promise ->
      val meter = FfmpegMeterLoader.instance
      if (meter == null) {
        promise.reject(
          CodedException(
            "ERR_FFMPEG_UNAVAILABLE",
            "This build does not include the FFmpeg meter (build with ZIBO_ANALYSIS_FFMPEG=1)",
            null,
          ),
        )
      } else {
        runAsync(promise) {
          meter.measure(context, uri, audioTrackOf(options) ?: 0, windowsOf(options), truePeakOf(options), cancelToken)
        }
      }
    }

    Function("cancel") {
      cancelToken.cancel()
    }

    // Screen-off analysis (M8): the foreground service and wake lock, plus a headless JS task.
    // React Native stops JS timers while the activity is paused unless a headless task is running,
    // and the library autosave and the retry schedule use timers, so the task is held for as long
    // as the service. The JS side registers BACKGROUND_TASK_KEY with a promise that settles when
    // the run releases the device.
    Function("startBackgroundWork") { initial: Map<String, Any?> ->
      val started = AnalysisForegroundService.start(context, contentOf(initial))
      if (started) startHeadlessTask()
      started
    }

    Function("updateBackgroundWork") { next: Map<String, Any?> ->
      AnalysisForegroundService.update(contentOf(next))
    }

    Function("stopBackgroundWork") {
      AnalysisForegroundService.stop()
      finishHeadlessTask()
    }

    // Lab runs take minutes; letting the screen lock mid-run can take the decoder away from us
    // (the system reclaims codecs from background apps), so the lab keeps the screen on while it
    // runs. Screen-off analysis uses the foreground service below instead (startBackgroundWork).
    Function("setKeepScreenOn") { on: Boolean ->
      val activity = appContext.currentActivity ?: return@Function
      activity.runOnUiThread {
        if (on) {
          activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
          activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
      }
    }
  }

  private fun startHeadlessTask() {
    val react = appContext.reactContext as? ReactContext ?: return
    UiThreadUtil.runOnUiThread {
      if (headlessTaskId != null) return@runOnUiThread
      try {
        headlessTaskId = HeadlessJsTaskContext.getInstance(react)
          .startTask(HeadlessJsTaskConfig(BACKGROUND_TASK_KEY, Arguments.createMap(), 0, true))
      } catch (t: Throwable) {
        Log.w(TAG, "Could not start the headless task: ${t.rootMessage()}")
      }
    }
  }

  private fun finishHeadlessTask() {
    val react = appContext.reactContext as? ReactContext ?: return
    UiThreadUtil.runOnUiThread {
      val id = headlessTaskId ?: return@runOnUiThread
      headlessTaskId = null
      // Usually already finished by JS (its promise settled); finishing twice does nothing.
      HeadlessJsTaskContext.getInstance(react).finishTask(id)
    }
  }

  private fun contentOf(map: Map<String, Any?>) = BackgroundWorkContent(
    title = map["title"] as? String ?: "",
    text = map["text"] as? String ?: "",
    done = map["done"].asIntOrNull() ?: 0,
    total = map["total"].asIntOrNull() ?: 0,
  )

  private fun audioTrackOf(options: Map<String, Any?>): Int? = options["audioTrack"].asIntOrNull()

  /** `options.truePeak`, default false (see ebur128_jni.c for why it is optional). */
  private fun truePeakOf(options: Map<String, Any?>): Boolean = options["truePeak"] == true

  /** `options.windows` as typed windows; malformed entries are skipped. */
  private fun windowsOf(options: Map<String, Any?>): List<LoudnessWindow> {
    val raw = options["windows"] as? List<*> ?: return emptyList()
    return raw.mapNotNull { item ->
      val map = item as? Map<*, *> ?: return@mapNotNull null
      val startSeconds = map["startSeconds"].asDoubleOrNull() ?: return@mapNotNull null
      val durationSeconds = map["durationSeconds"].asDoubleOrNull() ?: return@mapNotNull null
      if (durationSeconds <= 0.0 || startSeconds < 0.0) null else LoudnessWindow(startSeconds, durationSeconds)
    }
  }
}
