package expo.modules.zibomediaanalysis.ffmpeg

import android.content.Context
import android.net.Uri
import com.arthenica.ffmpegkit.FFmpegKit
import com.arthenica.ffmpegkit.FFmpegKitConfig
import com.arthenica.ffmpegkit.FFmpegSession
import com.arthenica.ffmpegkit.FFmpegSessionCompleteCallback
import com.arthenica.ffmpegkit.Level
import com.arthenica.ffmpegkit.ReturnCode
import expo.modules.zibomediaanalysis.AnalysisCancelledException
import expo.modules.zibomediaanalysis.CancelToken
import expo.modules.zibomediaanalysis.FfmpegLoudnessMeter
import expo.modules.zibomediaanalysis.LoudnessResults
import expo.modules.zibomediaanalysis.LoudnessWindow
import expo.modules.zibomediaanalysis.elapsedMs
import expo.modules.zibomediaanalysis.logD
import expo.modules.zibomediaanalysis.logW
import expo.modules.zibomediaanalysis.rootMessage
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Meter C: FFmpeg's `ebur128` filter through FFmpegKit (community fork
 * `dev.ffmpegkit-maintained:ffmpeg`, package `com.arthenica.ffmpegkit`).
 *
 * Only compiled with `ZIBO_ANALYSIS_FFMPEG=1`. FFmpeg does its own demuxing and software decoding,
 * so this is the "what would we get if we did not depend on Android's decoders at all" reference
 * for the bake-off.
 *
 * Content URIs go through `FFmpegKitConfig.getSafParameterForRead`, which opens the document with
 * `ContentResolver` and hands FFmpeg a `saf:<n>.<ext>` URL backed by the file descriptor (seekable,
 * so `-ss` is cheap). One such URL is made per input; FFmpegKit closes it when the input closes.
 */
internal class FfmpegMeter : FfmpegLoudnessMeter {

  init {
    // Summary lines are logged at INFO; make sure they are captured.
    FFmpegKitConfig.setLogLevel(Level.AV_LOG_INFO)
  }

  private class Summary(
    val integratedLufs: Double?,
    val loudnessRangeLu: Double?,
    val truePeakDbtp: Double?,
    val samplePeakDbfs: Double?,
  )

  private class Run(val summary: Summary?, val durationSeconds: Double, val wallMs: Long, val error: String?)

  override fun measure(
    context: Context,
    uri: String,
    audioTrack: Int,
    windows: List<LoudnessWindow>,
    truePeak: Boolean,
    cancel: CancelToken,
  ): Map<String, Any?> {
    val start = System.nanoTime()
    val mode = if (windows.isEmpty()) "full" else "sampled"
    try {
      // The result run: the whole track, or all windows concatenated into one ebur128 pass
      // (concatenation is what gives a properly gated integrated loudness over the sample).
      val main = run(context, uri, audioTrack, windows, truePeak, cancel)
      val summary = main.summary
      if (main.error != null || summary == null) {
        return failure(main.error ?: "No ebur128 summary in FFmpeg output", mode, main.durationSeconds, start)
      }

      // Spread needs each window's own integrated value, so run them one by one as well. Extra
      // work for the sampled mode only; realtimeFactor below is computed from the main run alone.
      val perWindow = ArrayList<Double>()
      if (windows.size > 1) {
        for (w in windows) {
          val r = run(context, uri, audioTrack, listOf(w), truePeak, cancel)
          r.summary?.integratedLufs?.let { perWindow.add(it) }
        }
      }

      val analysedSeconds = if (windows.isEmpty()) main.durationSeconds else windows.sumOf { it.durationSeconds }
      val result = LoudnessResults.result(
        ok = true,
        errorMessage = null,
        integratedLufs = summary.integratedLufs,
        truePeakDbtp = summary.truePeakDbtp,
        samplePeakDbfs = summary.samplePeakDbfs,
        loudnessRangeLu = summary.loudnessRangeLu,
        spreadLu = LoudnessResults.spread(perWindow),
        analysedSeconds = analysedSeconds,
        durationSeconds = main.durationSeconds,
        mode = mode,
        meter = "ffmpeg",
        decoderName = "ffmpeg",
        wallMs = elapsedMs(start),
      ).toMutableMap()
      result["realtimeFactor"] = if (main.wallMs > 0) analysedSeconds / (main.wallMs / 1000.0) else 0.0
      return result
    } catch (e: AnalysisCancelledException) {
      throw e
    } catch (e: Throwable) {
      // Includes UnsatisfiedLinkError when the device ABI has no FFmpeg .so (armeabi-v7a, x86).
      logW("ffmpeg meter failed", e)
      return failure(e.rootMessage(), mode, 0.0, start)
    }
  }

  private fun run(
    context: Context,
    uri: String,
    audioTrack: Int,
    windows: List<LoudnessWindow>,
    truePeak: Boolean,
    cancel: CancelToken,
  ): Run {
    val args = buildArgs(context, uri, audioTrack, windows, truePeak)
    logD("ffmpeg ${args.joinToString(" ")}")
    val begin = System.nanoTime()
    val session = execute(args, cancel)
    val wallMs = elapsedMs(begin)
    val logs = session.allLogsAsString ?: ""
    val duration = parseDurationSeconds(logs)
    if (!ReturnCode.isSuccess(session.returnCode)) {
      return Run(null, duration, wallMs, "FFmpeg failed (${session.returnCode}): ${logs.takeLast(400).trim()}")
    }
    return Run(parseSummary(logs), duration, wallMs, null)
  }

  /**
   * Full: `-i IN -map 0:a:K -af ebur128=... -f null -`.
   * Windows: one `-ss S -t D -i IN` per window (accurate input seek, so only the window is
   * decoded), their audio concatenated and fed to a single ebur128.
   */
  private fun buildArgs(
    context: Context,
    uri: String,
    audioTrack: Int,
    windows: List<LoudnessWindow>,
    truePeak: Boolean,
  ): Array<String> {
    // Same peak work as meter B, so the bake-off compares like with like.
    val meter = if (truePeak) "ebur128=peak=sample+true:framelog=quiet" else "ebur128=peak=sample:framelog=quiet"
    val args = ArrayList<String>()
    args += listOf("-hide_banner", "-nostats")
    if (windows.isEmpty()) {
      args += listOf("-i", inputFor(context, uri), "-map", "0:a:$audioTrack", "-af", meter)
    } else {
      for (w in windows) {
        args += listOf("-ss", seconds(w.startSeconds), "-t", seconds(w.durationSeconds), "-i", inputFor(context, uri))
      }
      val labels = windows.indices.joinToString("") { "[$it:a:$audioTrack]" }
      val graph = if (windows.size == 1) {
        "${labels}$meter[o]"
      } else {
        "${labels}concat=n=${windows.size}:v=0:a=1[c];[c]$meter[o]"
      }
      args += listOf("-filter_complex", graph, "-map", "[o]")
    }
    args += listOf("-f", "null", "-")
    return args.toTypedArray()
  }

  private fun seconds(value: Double): String = String.format(Locale.US, "%.3f", value)

  private fun inputFor(context: Context, uri: String): String {
    val parsed = Uri.parse(uri)
    return when (parsed.scheme) {
      "content" -> FFmpegKitConfig.getSafParameterForRead(context, parsed)
      "file" -> parsed.path ?: uri
      else -> uri
    }
  }

  /** Runs the session asynchronously and polls so that `cancel()` can stop it. */
  private fun execute(args: Array<String>, cancel: CancelToken): FFmpegSession {
    val done = CountDownLatch(1)
    val session = FFmpegKit.executeWithArgumentsAsync(args, FFmpegSessionCompleteCallback { done.countDown() })
    while (!done.await(200, TimeUnit.MILLISECONDS)) {
      if (cancel.isCancelled) {
        FFmpegKit.cancel(session.sessionId)
        done.await(5, TimeUnit.SECONDS)
        throw AnalysisCancelledException()
      }
    }
    return session
  }

  // ------------------------------------------------------------- output parsing

  private val numberPattern = "(-?\\d+(?:\\.\\d+)?|-inf|inf|nan)"
  private val integratedRegex = Regex("\\bI:\\s+$numberPattern\\s+LUFS")
  private val rangeRegex = Regex("\\bLRA:\\s+$numberPattern\\s+LU\\b")
  private val peakRegex = Regex("\\bPeak:\\s+$numberPattern\\s+dBFS")
  private val durationRegex = Regex("Duration:\\s*(\\d+):(\\d{2}):(\\d{2}(?:\\.\\d+)?)")

  /**
   * Parses the block the filter prints at the end:
   * ```
   * [Parsed_ebur128_0 @ ...] Summary:
   *   Integrated loudness:
   *     I:         -23.0 LUFS
   *   Loudness range:
   *     LRA:         2.3 LU
   *   Sample peak:
   *     Peak:       -1.2 dBFS
   *   True peak:
   *     Peak:       -1.1 dBFS
   * ```
   */
  private fun parseSummary(logs: String): Summary? {
    val at = logs.lastIndexOf("Summary:")
    if (at < 0) return null
    val s = logs.substring(at)
    val samplePart = s.substringAfter("Sample peak:", "").substringBefore("True peak:")
    val truePart = s.substringAfter("True peak:", "")
    return Summary(
      integratedLufs = number(integratedRegex, s),
      loudnessRangeLu = number(rangeRegex, s),
      truePeakDbtp = number(peakRegex, truePart),
      samplePeakDbfs = number(peakRegex, samplePart),
    )
  }

  /** First capture of [regex] in [text] as a finite double; "-inf"/"nan" and no match give null. */
  private fun number(regex: Regex, text: String): Double? {
    val v = regex.find(text)?.groupValues?.get(1)?.toDoubleOrNull() ?: return null
    return if (v.isNaN() || v.isInfinite()) null else v
  }

  private fun parseDurationSeconds(logs: String): Double {
    val m = durationRegex.find(logs) ?: return 0.0
    val (h, min, sec) = m.destructured
    return h.toDouble() * 3600 + min.toDouble() * 60 + sec.toDouble()
  }

  private fun failure(message: String, mode: String, durationSeconds: Double, startNs: Long): Map<String, Any?> =
    LoudnessResults.result(
      ok = false,
      errorMessage = message,
      integratedLufs = null,
      truePeakDbtp = null,
      samplePeakDbfs = null,
      loudnessRangeLu = null,
      spreadLu = 0.0,
      analysedSeconds = 0.0,
      durationSeconds = durationSeconds,
      mode = mode,
      meter = "ffmpeg",
      decoderName = "ffmpeg",
      wallMs = elapsedMs(startNs),
    )
}
