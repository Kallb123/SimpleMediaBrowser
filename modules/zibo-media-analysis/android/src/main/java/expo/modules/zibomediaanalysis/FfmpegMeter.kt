package expo.modules.zibomediaanalysis

import android.content.Context

/**
 * Meter C of the M0 bake-off: FFmpeg's `ebur128` filter via FFmpegKit.
 *
 * The implementation lives in `src/ffmpeg/java` and is only compiled when the build flag
 * `ZIBO_ANALYSIS_FFMPEG=1` is set (see build.gradle). Main code reaches it only through this
 * interface and [FfmpegMeterLoader], so the default build has no FFmpeg dependency at all.
 */
internal interface FfmpegLoudnessMeter {
  /** Same result shape as `measureLoudness` (see [LoudnessResults]); `meter = 'ffmpeg'`. */
  fun measure(
    context: Context,
    uri: String,
    audioTrack: Int,
    windows: List<LoudnessWindow>,
    truePeak: Boolean,
    cancel: CancelToken,
  ): Map<String, Any?>
}

internal object FfmpegMeterLoader {
  private const val IMPL_CLASS = "expo.modules.zibomediaanalysis.ffmpeg.FfmpegMeter"

  /** The FFmpeg meter, or null in a build without the flag (the class is simply not there). */
  val instance: FfmpegLoudnessMeter? by lazy {
    try {
      Class.forName(IMPL_CLASS).getDeclaredConstructor().newInstance() as FfmpegLoudnessMeter
    } catch (e: ClassNotFoundException) {
      null
    } catch (e: Throwable) {
      // NoClassDefFoundError / UnsatisfiedLinkError: the class is present but FFmpegKit is not usable.
      logW("FFmpeg meter present but not loadable", e)
      null
    }
  }

  val available: Boolean get() = instance != null
}
