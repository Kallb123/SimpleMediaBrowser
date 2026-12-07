package expo.modules.zibomediaanalysis

import android.content.Context
import kotlin.math.log10
import kotlin.math.sqrt

/** Builds the `LoudnessResult` map of index.ts; shared by meter B and the optional FFmpeg meter C. */
internal object LoudnessResults {
  /** `20 * log10(linear)` for peaks; null for silence (-Infinity) or an invalid value. */
  fun linearToDb(linear: Double): Double? = (20.0 * log10(linear)).finiteOrNull()

  fun result(
    ok: Boolean,
    errorMessage: String?,
    integratedLufs: Double?,
    truePeakDbtp: Double?,
    samplePeakDbfs: Double?,
    loudnessRangeLu: Double?,
    spreadLu: Double,
    analysedSeconds: Double,
    durationSeconds: Double,
    mode: String,
    meter: String,
    decoderName: String?,
    wallMs: Long,
    meterMs: Long? = null,
    extractMs: Long? = null,
  ): Map<String, Any?> {
    val m = LinkedHashMap<String, Any?>()
    m["ok"] = ok
    if (errorMessage != null) m["errorMessage"] = errorMessage
    m["integratedLufs"] = integratedLufs?.finiteOrNull()
    m["truePeakDbtp"] = truePeakDbtp?.finiteOrNull()
    m["samplePeakDbfs"] = samplePeakDbfs?.finiteOrNull()
    m["loudnessRangeLu"] = loudnessRangeLu?.finiteOrNull()
    m["spreadLu"] = spreadLu
    m["analysedSeconds"] = analysedSeconds
    m["durationSeconds"] = durationSeconds
    m["mode"] = mode
    m["meter"] = meter
    if (decoderName != null) m["decoderName"] = decoderName
    m["wallMs"] = wallMs
    if (meterMs != null) m["meterMs"] = meterMs
    if (extractMs != null) m["extractMs"] = extractMs
    m["realtimeFactor"] = if (wallMs > 0) analysedSeconds / (wallMs / 1000.0) else 0.0
    return m
  }

  /** Population standard deviation of the finite values; 0 for fewer than two. */
  fun spread(values: List<Double>): Double {
    val v = values.filter { !it.isNaN() && !it.isInfinite() }
    if (v.size < 2) return 0.0
    val mean = v.average()
    return sqrt(v.sumOf { (it - mean) * (it - mean) } / v.size)
  }
}

/**
 * `measureLoudness(uri, {audioTrack, windows})`, meter B: MediaCodec (the decoder Media3 picks)
 * -> float PCM -> libebur128 over JNI.
 *
 * Full mode (no windows): one `ebur128` state fed the whole track.
 *
 * Sampled mode: one state per window. For each window the extractor seeks to the window start,
 * the codec is flushed, and exactly `durationSeconds` of content from the start time on is fed
 * to that window's own state (samples before the start, decoded from the previous sync frame,
 * are dropped). The integrated loudness is then `ebur128_loudness_global_multiple` over all the
 * states (see [Ebur128.loudnessGlobalMultiple]); `spreadLu` is the standard deviation of the
 * per-window integrated values, a cheap indicator of how much the loudness varies and therefore
 * how trustworthy a sampled estimate is.
 */
internal class LoudnessMeter(private val context: Context, private val cancel: CancelToken) {

  /** Receives PCM for one state; the state is created lazily once the real output format is known. */
  private class StateSink(
    private val truePeak: Boolean,
    private val onState: (Ebur128) -> Unit,
  ) : PcmSink {
    var state: Ebur128? = null
      private set

    /** Time spent inside libebur128, so decode cost and meter cost can be told apart. */
    var meterNs = 0L
      private set

    override fun onFormat(sampleRate: Int, channels: Int) {
      val s = state
      if (s == null) {
        val created = Ebur128(channels, sampleRate, truePeak)
        state = created
        onState(created)
      } else {
        check(s.channels == channels && s.sampleRate == sampleRate) {
          "Decoder output format changed mid-stream (${s.channels}ch ${s.sampleRate}Hz -> ${channels}ch ${sampleRate}Hz)"
        }
      }
    }

    override fun onSamples(samples: FloatArray, frames: Int) {
      val s = checkNotNull(state) { "Samples before output format" }
      val t = System.nanoTime()
      s.addFrames(samples, frames)
      meterNs += System.nanoTime() - t
    }
  }

  fun measure(uri: String, audioTrack: Int, windows: List<LoudnessWindow>, truePeak: Boolean): Map<String, Any?> {
    val start = System.nanoTime()
    val sampled = windows.isNotEmpty()
    val mode = if (sampled) "sampled" else "full"
    val states = ArrayList<Ebur128>()
    var decoder: AudioPcmDecoder? = null
    var analysedFrames = 0L
    var sampleRate = 0
    var meterNs = 0L
    try {
      decoder = AudioPcmDecoder.open(context, uri, audioTrack, cancel)
      val durationSeconds = if (decoder.durationUs > 0) decoder.durationUs / 1_000_000.0 else 0.0

      val perWindowLufs = ArrayList<Double>()
      val runs: List<LoudnessWindow?> = if (sampled) windows else listOf(null)
      for (w in runs) {
        cancel.throwIfCancelled()
        val sink = StateSink(truePeak) { states.add(it) }
        val startUs = if (w == null) 0L else Math.round(w.startSeconds * 1_000_000.0)
        val maxSeconds = w?.durationSeconds ?: Double.POSITIVE_INFINITY
        val frames = decoder.decode(startUs, maxSeconds, /* wallCapMs= */ 0, sink)
        meterNs += sink.meterNs
        analysedFrames += frames
        sampleRate = decoder.sampleRate
        val state = sink.state
        if (state != null && frames > 0 && sampled) perWindowLufs.add(state.loudnessGlobal())
      }

      // Windows that produced no audio (past the end of the file) have no state.
      val used = states
      if (used.isEmpty() || analysedFrames == 0L) {
        return failure("No audio could be decoded", mode, decoder.decoderName, durationSeconds, start)
      }

      val integrated = if (used.size == 1) used[0].loudnessGlobal() else Ebur128.loudnessGlobalMultiple(used)
      val range = if (used.size == 1) used[0].loudnessRange() else Ebur128.loudnessRangeMultiple(used)
      val truePeak = used.maxOf { it.truePeakLinear() }
      val samplePeak = used.maxOf { it.samplePeakLinear() }
      val analysedSeconds = if (sampleRate > 0) analysedFrames.toDouble() / sampleRate else 0.0

      return LoudnessResults.result(
        ok = true,
        errorMessage = null,
        integratedLufs = integrated,
        truePeakDbtp = LoudnessResults.linearToDb(truePeak),
        samplePeakDbfs = LoudnessResults.linearToDb(samplePeak),
        loudnessRangeLu = range,
        spreadLu = LoudnessResults.spread(perWindowLufs),
        analysedSeconds = analysedSeconds,
        durationSeconds = if (durationSeconds > 0) durationSeconds else analysedSeconds,
        mode = mode,
        meter = "ebur128",
        decoderName = decoder.decoderName,
        wallMs = elapsedMs(start),
        meterMs = meterNs / 1_000_000L,
        extractMs = decoder.extractNs / 1_000_000L,
      )
    } catch (e: AnalysisCancelledException) {
      throw e
    } catch (e: Exception) {
      logW("measureLoudness failed", e)
      return failure(e.rootMessage(), mode, decoder?.decoderName, 0.0, start)
    } finally {
      states.forEach { it.close() }
      decoder?.close()
    }
  }

  private fun failure(
    message: String,
    mode: String,
    decoderName: String?,
    durationSeconds: Double,
    startNs: Long,
  ): Map<String, Any?> = LoudnessResults.result(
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
    meter = "ebur128",
    decoderName = decoderName,
    wallMs = elapsedMs(startNs),
  )
}
