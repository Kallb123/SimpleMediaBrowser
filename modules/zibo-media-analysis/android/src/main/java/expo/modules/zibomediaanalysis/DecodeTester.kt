package expo.modules.zibomediaanalysis

import android.content.Context
import android.graphics.ImageFormat
import android.hardware.HardwareBuffer
import android.media.ImageReader
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs
import kotlin.math.min

/**
 * `decodeTest(uri, opts)`: proves the decoders really work by feeding them real samples.
 *
 * Catches the failure `checkSupport` cannot: a decoder that advertises support and then fails,
 * throws, produces silence (audio "plays" but is all zeros) or produces no frames (black screen).
 * Each stream (audio, video) is independent and has its own wall-time cap; a failure becomes
 * `ok = false` with a message, never a rejected promise.
 *
 * Both streams start at `startSeconds` (default 10 % of the duration, at most 60 s) so that the
 * test hits real content rather than studio logos and silence at the head of the file. Video
 * renders from where the seek landed instead when that is far before the start (see decodeVideo).
 */
internal class DecodeTester(private val context: Context, private val cancel: CancelToken) {

  fun run(uri: String, opts: Map<String, Any?>): Map<String, Any?> {
    val start = System.nanoTime()
    val result = LinkedHashMap<String, Any?>()
    val audioTrack = opts["audioTrack"].asIntOrNull()
    val videoTrack = opts["videoTrack"].asIntOrNull()
    val audioSeconds = opts["audioSeconds"].asDoubleOrNull() ?: DEFAULT_AUDIO_SECONDS
    val startSeconds = opts["startSeconds"].asDoubleOrNull()

    if (audioTrack != null) result["audio"] = decodeAudio(uri, audioTrack, audioSeconds, startSeconds)
    cancel.throwIfCancelled()
    if (videoTrack != null) result["video"] = decodeVideo(uri, videoTrack, startSeconds)
    result["wallMs"] = elapsedMs(start)
    return result
  }

  private fun defaultStartUs(durationUs: Long): Long =
    if (durationUs > 0) min((durationUs * 0.10).toLong(), 60_000_000L) else 0L

  private fun streamResult(
    ok: Boolean,
    decoderName: String?,
    errorMessage: String?,
    decodedSeconds: Double,
    startNs: Long,
    steadyRealtimeFactor: Double? = null,
    inconclusive: Boolean = false,
    reclaimed: Boolean = false,
  ): LinkedHashMap<String, Any?> {
    val wallMs = elapsedMs(startNs)
    val m = LinkedHashMap<String, Any?>()
    m["ok"] = ok
    if (inconclusive) m["inconclusive"] = true
    if (reclaimed) m["reclaimed"] = true
    if (decoderName != null) m["decoderName"] = decoderName
    if (errorMessage != null) m["errorMessage"] = errorMessage
    m["decodedSeconds"] = decodedSeconds
    m["wallMs"] = wallMs
    // Steady-state speed when known: a 1-2 s test is dominated by opening the file, starting the
    // codec and decoding pre-roll from the previous key frame, which decodedSeconds / wallMs
    // would count against the decoder. Falls back to that ratio when there were too few outputs.
    m["realtimeFactor"] = steadyRealtimeFactor ?: if (wallMs > 0) decodedSeconds / (wallMs / 1000.0) else 0.0
    return m
  }

  // ---------------------------------------------------------------- audio

  /** Tracks the highest absolute sample and whether every sample was exactly zero. */
  private class PeakSink : PcmSink {
    var channels = 1
    var peak = 0f
    var allZero = true

    override fun onFormat(sampleRate: Int, channels: Int) {
      this.channels = channels
    }

    override fun onSamples(samples: FloatArray, frames: Int) {
      for (i in 0 until frames * channels) {
        val a = abs(samples[i])
        if (a > peak) peak = a
      }
      if (peak > 0f) allZero = false
    }
  }

  private fun decodeAudio(uri: String, kindIndex: Int, seconds: Double, startSeconds: Double?): Map<String, Any?> {
    val start = System.nanoTime()
    val sink = PeakSink()
    var decoder: AudioPcmDecoder? = null
    try {
      decoder = AudioPcmDecoder.open(context, uri, kindIndex, cancel)
      val startUs = if (startSeconds != null) Math.round(startSeconds * 1e6) else defaultStartUs(decoder.durationUs)
      val frames = decoder.decode(startUs, seconds, STREAM_CAP_MS, sink)
      val decodedSeconds = if (decoder.sampleRate > 0) frames.toDouble() / decoder.sampleRate else 0.0
      val ok = frames > 0
      val m = streamResult(
        ok,
        decoder.decoderName,
        when {
          ok -> null
          decoder.samplesRead == 0 -> "Extractor returned no audio samples from ${startUs / 1_000_000} s (read error or end of file; see logcat MediaExtractorCompat)"
          else -> "Decoder produced no audio from ${decoder.samplesRead} samples"
        },
        decodedSeconds,
        start,
        decoder.steadyRealtimeFactor(),
      )
      m["allZero"] = sink.allZero
      m["peak"] = min(1.0, sink.peak.toDouble())
      return m
    } catch (e: AnalysisCancelledException) {
      throw e
    } catch (e: Exception) {
      logW("audio decode test failed", e)
      val partial = if (decoder != null && decoder.sampleRate > 0) decoder.deliveredFrames.toDouble() / decoder.sampleRate else 0.0
      val m = streamResult(false, decoder?.decoderName, e.rootMessage(), partial, start, reclaimed = e.isReclaimed())
      m["allZero"] = sink.allZero
      m["peak"] = min(1.0, sink.peak.toDouble())
      return m
    } finally {
      decoder?.close()
    }
  }

  // ---------------------------------------------------------------- video

  private fun decodeVideo(uri: String, kindIndex: Int, startSeconds: Double?): Map<String, Any?> {
    val start = System.nanoTime()
    var extractor: androidx.media3.exoplayer.MediaExtractorCompat? = null
    var codec: MediaCodec? = null
    var reader: ImageReader? = null
    var thread: HandlerThread? = null
    var decoderName: String? = null
    val images = AtomicInteger(0)
    var rendered = 0
    var firstPtsUs = -1L
    var lastPtsUs = -1L
    var declaredFps = 0.0
    var renderFromUs = 0L
    // Every output buffer, pre-roll included, for the steady-state speed (see streamResult).
    var firstOutNs = 0L
    var lastOutNs = 0L
    var firstOutPtsUs = -1L
    var lastOutPtsUs = -1L
    fun steadyRtf(): Double? =
      if (firstOutPtsUs < 0 || lastOutNs <= firstOutNs || lastOutPtsUs <= firstOutPtsUs) null
      else ((lastOutPtsUs - firstOutPtsUs) / 1e6) / ((lastOutNs - firstOutNs) / 1e9)

    fun decodedSeconds(): Double {
      if (rendered == 0) return 0.0
      val frameDurSec = when {
        declaredFps > 0 -> 1.0 / declaredFps
        rendered > 1 -> (lastPtsUs - firstPtsUs) / 1e6 / (rendered - 1)
        else -> 0.0
      }
      return if (rendered > 1) (lastPtsUs - firstPtsUs) / 1e6 + frameDurSec else frameDurSec
    }

    fun withVideoFields(m: LinkedHashMap<String, Any?>): Map<String, Any?> {
      m["frames"] = images.get()
      val fps = when {
        declaredFps > 0 -> declaredFps
        rendered > 1 && lastPtsUs > firstPtsUs -> (rendered - 1) / ((lastPtsUs - firstPtsUs) / 1e6)
        else -> 0.0
      }
      if (fps > 0) m["frameRate"] = fps
      m["startSeconds"] = renderFromUs / 1e6
      return m
    }

    try {
      val ex = ExtractorSupport.open(context, uri)
      extractor = ex
      val trackIndex = ExtractorSupport.findTrack(ex, "video/", kindIndex)
      require(trackIndex >= 0) { "No video track $kindIndex in the file" }
      ex.selectTrack(trackIndex)
      val format = ex.getTrackFormat(trackIndex)
      val width = format.getInteger(MediaFormat.KEY_WIDTH)
      val height = format.getInteger(MediaFormat.KEY_HEIGHT)
      declaredFps = frameRateOf(format)
      val startUs = if (startSeconds != null) Math.round(startSeconds * 1e6) else defaultStartUs(ExtractorSupport.durationUs(format))

      // Frames go to an ImageReader surface: no UI needed, but the decoder really renders.
      // Its listener drains and closes every image straight away on its own thread, so the
      // reader's 3 buffers never run out and the decoder never blocks on output.
      // PRIVATE format: the reader takes whatever buffer layout the decoder picks, as a real video
      // surface does, and the test never reads pixels. A YUV_420_888 reader can't take a 10-bit
      // decoder's output (P010), so Main 10 / 10-bit files would fail the test whether or not the
      // device can play them.
      val t = HandlerThread("ZiboDecodeTestImages")
      t.start()
      thread = t
      val r = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        ImageReader.newInstance(width, height, ImageFormat.PRIVATE, 3, HardwareBuffer.USAGE_GPU_SAMPLED_IMAGE)
      } else {
        ImageReader.newInstance(width, height, ImageFormat.PRIVATE, 3)
      }
      reader = r
      r.setOnImageAvailableListener({ rd ->
        try {
          while (true) {
            val img = rd.acquireNextImage() ?: break
            img.close()
            images.incrementAndGet()
          }
        } catch (e: IllegalStateException) {
          // Reader closed while draining: the test is over.
        }
      }, Handler(t.looper))

      val c = ExtractorSupport.createDecoder(format)
      codec = c
      decoderName = c.name
      c.configure(format, r.surface, null, 0)
      c.start()
      ex.seekTo(startUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
      // A file without a seek index (an MKV with no Cues) lands far before the start, often at 0.
      // Decoding all the way up to the start would use up the time cap, so render from where it
      // landed instead.
      val landedUs = ex.sampleTime
      renderFromUs = if (landedUs >= 0 && startUs - landedUs > MAX_PREROLL_US) landedUs else startUs

      val info = MediaCodec.BufferInfo()
      val begin = System.nanoTime()
      var lastProgress = begin
      var inputDone = false
      var done = false
      while (!done) {
        cancel.throwIfCancelled()
        val now = System.nanoTime()
        if ((now - begin) / 1_000_000L > STREAM_CAP_MS) {
          throw DecodeTimeoutException("Video decode timed out after ${STREAM_CAP_MS / 1000} s")
        }
        if ((now - lastProgress) / 1_000_000L > AudioPcmDecoder.STALL_MS) {
          throw DecodeStalledException("Video decoder $decoderName made no progress")
        }

        if (!inputDone) {
          val inIdx = c.dequeueInputBuffer(0)
          if (inIdx >= 0) {
            val buf = c.getInputBuffer(inIdx)
            val size = if (buf != null) ex.readSampleData(buf, 0) else -1
            if (size < 0) {
              c.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
              inputDone = true
            } else {
              c.queueInputBuffer(inIdx, 0, size, ex.sampleTime, 0)
              ex.advance()
            }
            lastProgress = now
          }
        }

        val outIdx = c.dequeueOutputBuffer(info, 10_000)
        if (outIdx >= 0) {
          lastProgress = now
          // With a Surface as output some decoders report size 0 for real frames, so a buffer
          // counts as a frame unless it is an empty end-of-stream marker.
          val isFrame = info.size > 0 || (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) == 0
          if (isFrame) {
            val t = System.nanoTime()
            if (firstOutPtsUs < 0) {
              firstOutPtsUs = info.presentationTimeUs
              firstOutNs = t
            }
            lastOutPtsUs = info.presentationTimeUs
            lastOutNs = t
          }
          // Frames before the start were decoded only to reach it from the previous key frame.
          val render = isFrame && info.presentationTimeUs >= renderFromUs
          c.releaseOutputBuffer(outIdx, render)
          if (render) {
            if (rendered == 0) firstPtsUs = info.presentationTimeUs
            lastPtsUs = info.presentationTimeUs
            rendered++
            if (decodedSeconds() >= VIDEO_SECONDS) done = true
          }
          if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) done = true
        }
        // INFO_OUTPUT_FORMAT_CHANGED / INFO_TRY_AGAIN_LATER: nothing to do, surface output.
      }

      // Rendering is asynchronous: give the reader a moment to deliver what was released.
      val settle = System.nanoTime()
      while (images.get() < rendered && elapsedMs(settle) < 500) Thread.sleep(20)

      val seconds = decodedSeconds()
      val ok = rendered > 0 && images.get() > 0
      val message = when {
        rendered == 0 -> "Decoder produced no frames"
        images.get() == 0 -> "Decoder output $rendered frames but the ImageReader received none"
        else -> null
      }
      return withVideoFields(streamResult(ok, decoderName, message, seconds, start, steadyRtf()))
    } catch (e: AnalysisCancelledException) {
      throw e
    } catch (e: DecodeTimeoutException) {
      // Out of time while the decoder was still producing frames: it works, it is just slow (the
      // low realtimeFactor raises may-stutter), or it never got through the pre-roll to the start.
      logW("video decode test timed out", e)
      return withVideoFields(
        when {
          rendered > 0 && images.get() > 0 -> streamResult(true, decoderName, null, decodedSeconds(), start, steadyRtf())
          firstOutPtsUs >= 0 -> streamResult(
            false,
            decoderName,
            "${e.message} before reaching the test point (the decoder was still producing frames)",
            decodedSeconds(),
            start,
            steadyRtf(),
            inconclusive = true,
          )
          else -> streamResult(false, decoderName, e.rootMessage(), decodedSeconds(), start, steadyRtf())
        },
      )
    } catch (e: Exception) {
      logW("video decode test failed", e)
      return withVideoFields(
        streamResult(false, decoderName, e.rootMessage(), decodedSeconds(), start, steadyRtf(), reclaimed = e.isReclaimed()),
      )
    } finally {
      try {
        codec?.stop()
      } catch (e: Exception) {
        // Already stopped or never started.
      }
      try {
        codec?.release()
      } catch (e: Exception) {
        logW("video codec.release failed", e)
      }
      try {
        reader?.close()
      } catch (e: Exception) {
        // ignore
      }
      thread?.quitSafely()
      extractor?.release()
    }
  }

  /** `KEY_FRAME_RATE` is an Int in some extractors and a Float in others. */
  private fun frameRateOf(format: MediaFormat): Double {
    if (!format.containsKey(MediaFormat.KEY_FRAME_RATE)) return 0.0
    return try {
      format.getFloat(MediaFormat.KEY_FRAME_RATE).toDouble()
    } catch (e: ClassCastException) {
      format.getInteger(MediaFormat.KEY_FRAME_RATE).toDouble()
    }
  }

  companion object {
    const val DEFAULT_AUDIO_SECONDS = 2.0
    const val VIDEO_SECONDS = 1.0

    /** Per-stream wall-time cap from the plan: a hung decoder must not hang the lab. */
    const val STREAM_CAP_MS = 10_000L

    /**
     * A seek that lands further than this before the start is treated as a file without a seek
     * index. Key frames are rarely more than 10 s apart.
     */
    const val MAX_PREROLL_US = 15_000_000L
  }
}
