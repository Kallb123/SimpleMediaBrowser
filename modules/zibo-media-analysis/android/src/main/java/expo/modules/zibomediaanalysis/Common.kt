package expo.modules.zibomediaanalysis

import android.media.MediaCodec
import android.util.Log
import java.util.concurrent.atomic.AtomicBoolean

internal const val TAG = "ZiboMediaAnalysis"

/** Event sent when the user stops a screen-off run from its notification (or the system's time limit ends it). */
internal const val BACKGROUND_STOP_EVENT = "onBackgroundWorkStop"

/** Headless JS task key held during a screen-off run; index.ts exports the same string. */
internal const val BACKGROUND_TASK_KEY = "ZiboLibraryAnalysis"

// Media3 marks most of what this module uses (MetadataRetriever, MediaExtractorCompat, MediaCodecUtil,
// renderers) as @UnstableApi. That is an androidx.annotation.RequiresOptIn marker which kotlinc does not
// enforce (only Android lint does, and the Expo module plugin sets lint abortOnError = false), so no
// opt-in annotations are needed. The API surface is pinned by the media3 1.8.0 dependency, as in expo-video.

/** Thrown at a cancellation checkpoint; the module turns it into a promise rejection 'ERR_CANCELLED'. */
internal class AnalysisCancelledException : RuntimeException("Analysis cancelled")

/**
 * Cooperative cancellation shared by every long-running call. `reset()` is called when a new call
 * starts, `cancel()` from JS; decode loops and window loops call `throwIfCancelled()`.
 */
internal class CancelToken {
  private val flag = AtomicBoolean(false)

  fun reset() = flag.set(false)
  fun cancel() = flag.set(true)
  val isCancelled: Boolean get() = flag.get()

  fun throwIfCancelled() {
    if (flag.get()) throw AnalysisCancelledException()
  }
}

/** One stretch of the track to measure, in seconds (mirrors `LoudnessWindow` in index.ts). */
internal data class LoudnessWindow(val startSeconds: Double, val durationSeconds: Double)

internal fun logD(message: String) {
  Log.d(TAG, message)
}

internal fun logW(message: String, t: Throwable? = null) {
  if (t != null) Log.w(TAG, message, t) else Log.w(TAG, message)
}

/** Nanoseconds elapsed since [startNs], as whole milliseconds. */
internal fun elapsedMs(startNs: Long): Long = (System.nanoTime() - startNs) / 1_000_000L

/** `Double`, or null when it is NaN or infinite (those cannot cross the JS bridge as numbers). */
internal fun Double.finiteOrNull(): Double? = if (isNaN() || isInfinite()) null else this

internal fun Any?.asDoubleOrNull(): Double? = (this as? Number)?.toDouble()

internal fun Any?.asIntOrNull(): Int? = (this as? Number)?.toInt()

/**
 * Message of the innermost cause that has one, for readable error strings. Blank messages count
 * as none (the class name stands in), and a `MediaCodec.CodecException` adds its error code and
 * reclaim/transient flags: a codec taken back by the system (e.g. when the screen locks) reports
 * itself only that way.
 */
internal fun Throwable.rootMessage(): String {
  var t: Throwable = this
  val seen = HashSet<Throwable>()
  while (t.cause != null && seen.add(t)) t = t.cause!!
  val outer = this.describe()
  val inner = t.describe()
  val innerName = t.javaClass.simpleName
  return when {
    t === this -> outer ?: innerName
    outer != null && inner != null && outer != inner -> "$outer ($innerName: $inner)"
    else -> inner ?: outer ?: "${javaClass.simpleName} ($innerName)"
  }
}

/**
 * True when a `MediaCodec.CodecException` with `ERROR_RECLAIMED` is anywhere in the cause chain:
 * the system took the codec back (usually because the app went to the background). That says
 * nothing about the file, so callers report it as `reclaimed` and the item is retried later
 * (plan §3.4), never recorded as a decode failure.
 */
internal fun Throwable.isReclaimed(): Boolean {
  var t: Throwable? = this
  val seen = HashSet<Throwable>()
  while (t != null && seen.add(t)) {
    if (t is MediaCodec.CodecException && t.errorCode == MediaCodec.CodecException.ERROR_RECLAIMED) return true
    t = t.cause
  }
  return false
}

private fun Throwable.describe(): String? {
  val msg = message?.takeIf { it.isNotBlank() }
  val codec = this as? MediaCodec.CodecException ?: return msg
  val detail = buildString {
    append("CodecException code ${codec.errorCode}")
    if (codec.errorCode == MediaCodec.CodecException.ERROR_RECLAIMED) append(" (reclaimed by the system)")
    if (codec.isTransient) append(" transient")
    if (codec.isRecoverable) append(" recoverable")
  }
  return if (msg != null) "$msg [$detail]" else detail
}
