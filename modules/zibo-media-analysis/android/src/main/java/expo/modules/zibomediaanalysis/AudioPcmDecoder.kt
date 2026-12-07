package expo.modules.zibomediaanalysis

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import androidx.media3.exoplayer.MediaExtractorCompat
import java.nio.ByteOrder

internal class DecodeTimeoutException(message: String) : Exception(message)

/** Raised when a decoder neither accepts input nor produces output for [AudioPcmDecoder.STALL_MS]. */
internal class DecodeStalledException(message: String) : Exception(message)

/** Receives decoded audio as interleaved float PCM in the range -1..1. */
internal interface PcmSink {
  /** Called when the decoder reports (or changes) its output format; always before the first samples. */
  fun onFormat(sampleRate: Int, channels: Int)

  /** [frames] interleaved frames at the start of [samples] (`frames * channels` floats). */
  fun onSamples(samples: FloatArray, frames: Int)
}

/**
 * Decodes one audio track to float PCM with the same `MediaCodec` decoder Media3 would pick.
 *
 * One instance = one open file + one started codec; [decode] can be called repeatedly (seek,
 * flush, decode a stretch), which is how the sampled loudness mode visits several windows
 * without reopening the file each time.
 *
 * Float output is requested (`KEY_PCM_ENCODING`), but plenty of decoders still return 16-bit;
 * the output format change tells us which one we got and both are converted to floats here.
 */
internal class AudioPcmDecoder private constructor(
  private val cancel: CancelToken,
  private val extractor: MediaExtractorCompat,
  private val codec: MediaCodec,
  val durationUs: Long,
  inputSampleRate: Int,
  inputChannels: Int,
) : AutoCloseable {

  val decoderName: String = codec.name
  var sampleRate: Int = inputSampleRate
    private set
  var channelCount: Int = inputChannels
    private set

  /** Frames handed to the sink by the most recent [decode] call (valid even if it threw). */
  var deliveredFrames: Long = 0
    private set

  /**
   * Encoded samples the extractor gave the most recent [decode] call. Zero means the extractor
   * reported end of input straight away: `MediaExtractorCompat` turns read errors into end of
   * input (logged under its own tag), so this is how a dead data source shows up.
   */
  var samplesRead: Int = 0
    private set

  private var pcmEncoding = AudioFormat.ENCODING_PCM_16BIT
  private var decodedBefore = false
  /** Set once the codec has reported its output format; it is not reported again after a flush. */
  private var outputFormatKnown = false

  // Steady-state decode speed of the most recent [decode]: content time spanned by the output
  // buffers (pre-roll before the start included, since decoding it is real work) over the wall
  // time between the first and last of them, so file opening and codec start-up don't count.
  private var firstOutputNs = 0L
  private var lastOutputNs = 0L
  private var firstOutputPtsUs = -1L
  private var lastOutputPtsUs = -1L

  /**
   * Content seconds per wall second while the decoder was producing output in the most recent
   * [decode], or null when it produced fewer than two output buffers.
   */
  fun steadyRealtimeFactor(): Double? {
    if (firstOutputPtsUs < 0 || lastOutputNs <= firstOutputNs || lastOutputPtsUs <= firstOutputPtsUs) return null
    return ((lastOutputPtsUs - firstOutputPtsUs) / 1e6) / ((lastOutputNs - firstOutputNs) / 1e9)
  }
  /**
   * Wall time spent in the extractor (reading and advancing samples) over this decoder's life,
   * so a slow run can be split into file reading, decoding and metering.
   */
  var extractNs: Long = 0
    private set

  private var floatBuf = FloatArray(0)
  private var shortBuf = ShortArray(0)

  /**
   * Seeks to [startUs] (to the previous sync sample, then drops output before the start), decodes
   * up to [maxSeconds] of content (`Double.POSITIVE_INFINITY` = to the end of the track) and
   * feeds it to [sink]. [wallCapMs] > 0 bounds the wall time, throwing [DecodeTimeoutException].
   * Returns the number of frames delivered.
   */
  fun decode(startUs: Long, maxSeconds: Double, wallCapMs: Long, sink: PcmSink): Long {
    deliveredFrames = 0
    samplesRead = 0
    firstOutputPtsUs = -1L
    lastOutputPtsUs = -1L
    if (decodedBefore) codec.flush()
    decodedBefore = true
    // The codec announces its output format once, on the first decode; a later decode (the next
    // sampled-loudness window) gets a fresh sink that must still hear it before any samples.
    if (outputFormatKnown) sink.onFormat(sampleRate, channelCount)
    extractor.seekTo(startUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)

    val info = MediaCodec.BufferInfo()
    val begin = System.nanoTime()
    var lastProgress = begin
    var inputDone = false
    var limitFrames = frameLimit(maxSeconds)

    // Pipelined: every pass fills all the input buffers the codec will take, then drains all the
    // output that is ready, and only blocks (briefly, on output) when neither moved. Queueing one
    // input per output instead caps throughput at one codec round trip per ~21 ms AAC frame.
    while (true) {
      cancel.throwIfCancelled()
      val now = System.nanoTime()
      if (wallCapMs > 0 && (now - begin) / 1_000_000L > wallCapMs) {
        throw DecodeTimeoutException("Audio decode timed out after ${wallCapMs / 1000} s")
      }
      if ((now - lastProgress) / 1_000_000L > STALL_MS) {
        throw DecodeStalledException("Audio decoder $decoderName made no progress for ${STALL_MS / 1000} s")
      }

      var fed = false
      while (!inputDone) {
        val inIdx = codec.dequeueInputBuffer(0)
        if (inIdx < 0) break
        val buf = codec.getInputBuffer(inIdx)
        val t = System.nanoTime()
        val size = if (buf != null) extractor.readSampleData(buf, 0) else -1
        if (size < 0) {
          extractNs += System.nanoTime() - t
          codec.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
          inputDone = true
        } else {
          val pts = extractor.sampleTime
          extractor.advance()
          extractNs += System.nanoTime() - t
          codec.queueInputBuffer(inIdx, 0, size, pts, 0)
          samplesRead++
        }
        fed = true
      }
      if (fed) lastProgress = now

      var timeoutUs = if (fed) 0L else 10_000L
      while (true) {
        val outIdx = codec.dequeueOutputBuffer(info, timeoutUs)
        timeoutUs = 0L
        if (outIdx >= 0) {
          lastProgress = System.nanoTime()
          if (info.size > 0 && (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
            if (firstOutputPtsUs < 0) {
              firstOutputPtsUs = info.presentationTimeUs
              firstOutputNs = lastProgress
            }
            lastOutputPtsUs = info.presentationTimeUs
            lastOutputNs = lastProgress
            deliver(outIdx, info, startUs, limitFrames, sink)
          }
          val endOfStream = (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
          codec.releaseOutputBuffer(outIdx, false)
          if (endOfStream || deliveredFrames >= limitFrames) return deliveredFrames
        } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
          readOutputFormat(sink)
          limitFrames = frameLimit(maxSeconds)
        } else if (outIdx == MediaCodec.INFO_TRY_AGAIN_LATER) {
          break
        }
        // Anything else (the deprecated buffers-changed): just ask again.
      }
    }
  }

  private fun frameLimit(maxSeconds: Double): Long =
    if (maxSeconds.isInfinite() || sampleRate <= 0) Long.MAX_VALUE else Math.round(maxSeconds * sampleRate)

  private fun readOutputFormat(sink: PcmSink) {
    val f = codec.outputFormat
    if (f.containsKey(MediaFormat.KEY_SAMPLE_RATE)) sampleRate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE)
    if (f.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) channelCount = f.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
    // Absent key means 16-bit PCM, per the MediaCodec docs.
    pcmEncoding = if (f.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
      f.getInteger(MediaFormat.KEY_PCM_ENCODING)
    } else {
      AudioFormat.ENCODING_PCM_16BIT
    }
    logD("audio output format: $decoderName ${sampleRate}Hz ${channelCount}ch encoding=$pcmEncoding")
    outputFormatKnown = true
    sink.onFormat(sampleRate, channelCount)
  }

  private fun deliver(outIdx: Int, info: MediaCodec.BufferInfo, startUs: Long, limitFrames: Long, sink: PcmSink) {
    val bb = codec.getOutputBuffer(outIdx) ?: return
    bb.position(info.offset)
    bb.limit(info.offset + info.size)
    bb.order(ByteOrder.nativeOrder())

    val ch = channelCount
    if (ch <= 0 || sampleRate <= 0) return
    val bytesPerSample = when (pcmEncoding) {
      AudioFormat.ENCODING_PCM_FLOAT -> 4
      AudioFormat.ENCODING_PCM_16BIT -> 2
      else -> throw UnsupportedOperationException("Decoder output PCM encoding $pcmEncoding is not handled")
    }
    val frames = info.size / bytesPerSample / ch
    if (frames <= 0) return
    val samples = frames * ch
    if (floatBuf.size < samples) floatBuf = FloatArray(samples)

    if (pcmEncoding == AudioFormat.ENCODING_PCM_FLOAT) {
      bb.asFloatBuffer().get(floatBuf, 0, samples)
    } else {
      if (shortBuf.size < samples) shortBuf = ShortArray(samples)
      bb.asShortBuffer().get(shortBuf, 0, samples)
      for (i in 0 until samples) floatBuf[i] = shortBuf[i] / 32768f
    }

    // Drop output before the requested start (decoding began at the previous sync sample).
    var skip = 0
    if (info.presentationTimeUs < startUs) {
      skip = ((startUs - info.presentationTimeUs) * sampleRate / 1_000_000L).toInt()
      if (skip >= frames) return
    }
    var n = frames - skip
    val remaining = limitFrames - deliveredFrames
    if (n > remaining) n = remaining.toInt()
    if (n <= 0) return
    if (skip > 0) System.arraycopy(floatBuf, skip * ch, floatBuf, 0, n * ch)
    sink.onSamples(floatBuf, n)
    deliveredFrames += n
  }

  override fun close() {
    try {
      codec.stop()
    } catch (e: Exception) {
      // Already stopped or in an error state; release() below still frees it.
    }
    try {
      codec.release()
    } catch (e: Exception) {
      logW("codec.release failed", e)
    }
    extractor.release()
  }

  companion object {
    const val STALL_MS = 15_000L

    /**
     * Opens the [audioKindIndex]-th audio track of [uri] and starts its decoder. Throws on any
     * failure (no such track, no decoder, configure error); resources are released on failure.
     */
    fun open(context: Context, uri: String, audioKindIndex: Int, cancel: CancelToken): AudioPcmDecoder {
      val extractor = ExtractorSupport.open(context, uri)
      try {
        val trackIndex = ExtractorSupport.findTrack(extractor, "audio/", audioKindIndex)
        require(trackIndex >= 0) { "No audio track $audioKindIndex in the file" }
        extractor.selectTrack(trackIndex)
        val format = extractor.getTrackFormat(trackIndex)
        val durationUs = ExtractorSupport.durationUs(format)
        val sr = if (format.containsKey(MediaFormat.KEY_SAMPLE_RATE)) format.getInteger(MediaFormat.KEY_SAMPLE_RATE) else 0
        val ch = if (format.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) format.getInteger(MediaFormat.KEY_CHANNEL_COUNT) else 0

        val codec: MediaCodec = try {
          startCodec(extractor.getTrackFormat(trackIndex), requestFloat = true)
        } catch (e: Exception) {
          // Some decoders reject the float request outright: retry with their default (16-bit).
          logW("audio decoder start with float PCM failed, retrying without", e)
          startCodec(extractor.getTrackFormat(trackIndex), requestFloat = false)
        }
        return AudioPcmDecoder(cancel, extractor, codec, durationUs, sr, ch)
      } catch (e: Throwable) {
        extractor.release()
        throw e
      }
    }

    /** Creates, configures and starts the decoder for [format]; releases it again if that fails. */
    private fun startCodec(format: MediaFormat, requestFloat: Boolean): MediaCodec {
      val codec = ExtractorSupport.createDecoder(format)
      try {
        if (requestFloat) format.setInteger(MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_FLOAT)
        codec.configure(format, null, null, 0)
        codec.start()
        return codec
      } catch (e: Throwable) {
        try {
          codec.release()
        } catch (ignored: Exception) {
          // The original failure is the interesting one.
        }
        throw e
      }
    }
  }
}
