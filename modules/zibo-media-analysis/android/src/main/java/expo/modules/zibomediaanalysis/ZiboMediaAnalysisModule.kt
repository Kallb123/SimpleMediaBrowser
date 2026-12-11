package expo.modules.zibomediaanalysis

import android.content.Context
import android.util.Log
import android.view.WindowManager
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

    OnDestroy {
      cancelToken.cancel()
      executor.shutdownNow()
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

    // Lab runs take minutes; letting the screen lock mid-run can take the decoder away from us
    // (the system reclaims codecs from background apps), so the lab keeps the screen on while it
    // runs. A real background analysis would need a foreground service instead.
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
