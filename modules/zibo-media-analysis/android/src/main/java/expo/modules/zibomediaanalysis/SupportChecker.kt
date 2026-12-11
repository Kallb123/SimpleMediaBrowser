package expo.modules.zibomediaanalysis

import android.content.Context
import android.os.Handler
import android.os.HandlerThread
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.Metadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.text.CueGroup
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.Renderer
import androidx.media3.exoplayer.RendererCapabilities
import androidx.media3.exoplayer.audio.AudioRendererEventListener
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil
import androidx.media3.exoplayer.metadata.MetadataOutput
import androidx.media3.exoplayer.text.TextOutput
import androidx.media3.exoplayer.video.VideoRendererEventListener
import java.util.concurrent.Callable
import java.util.concurrent.FutureTask
import androidx.media3.exoplayer.mediacodec.MediaCodecInfo as ExoCodecInfo

/** The decoder Media3 would try first for a format. */
internal class DecoderChoice(
  val name: String,
  val hardwareAccelerated: Boolean,
  /** MIME type the decoder was found for: the format's own, or the Dolby Vision / JOC fallback. */
  val mimeType: String,
)

/**
 * Decoder selection exactly as `MediaCodecRenderer` does it: query `MediaCodecUtil` for the
 * sample MIME type (primary decoders for the format first), and for Dolby Vision or E-AC-3 JOC
 * fall back to the alternative MIME type (HEVC/AVC base layer, plain E-AC-3) when no decoder
 * exists for the original.
 */
internal object DecoderPicker {
  fun pick(format: Format): DecoderChoice? {
    val mime = format.sampleMimeType ?: return null
    if (!MimeTypes.isVideo(mime) && !MimeTypes.isAudio(mime)) return null
    return try {
      var usedMime: String = mime
      var infos: List<ExoCodecInfo> = MediaCodecUtil.getDecoderInfos(mime, /* secure= */ false, /* tunneling= */ false)
      if (infos.isEmpty()) {
        val alt = MediaCodecUtil.getAlternativeCodecMimeType(format)
        if (alt != null) {
          usedMime = alt
          infos = MediaCodecUtil.getDecoderInfos(alt, false, false)
        }
      }
      // `MediaCodecRenderer` additionally sorts by how well each decoder supports this exact
      // format (profile/level, resolution), so do the same.
      val sorted = if (infos.size > 1) MediaCodecUtil.getDecoderInfosSortedByFormatSupport(infos, format) else infos
      sorted.firstOrNull()?.let { DecoderChoice(it.name, it.hardwareAccelerated, usedMime) }
    } catch (e: MediaCodecUtil.DecoderQueryException) {
      logW("decoder query failed for $mime", e)
      null
    }
  }
}

/**
 * `checkSupport(tracks)` (production: stored facts only, no file I/O) and the lab's
 * `checkSupportLive(uri, tracks)` (the same verdicts from a fresh extraction as well, to compare).
 *
 * "Can this device play this track" is answered by ExoPlayer's own renderers, not by a
 * re-implementation: `DefaultRenderersFactory.createRenderers()` builds the same MediaCodec video
 * and audio renderers and the text renderer that expo-video's player has, and
 * `Renderer.getCapabilities().supportsFormat(format)` is the call behind
 * `Tracks.Group.isTrackSupported()`, i.e. expo-video's `VideoTrack.isSupported`. The result is
 * the best `C.FormatSupport` over renderers of the matching track type, as ExoPlayer's
 * `DefaultTrackSelector` does.
 *
 * Renderers are only constructed and asked, never enabled, then released.
 */
internal class SupportChecker(private val context: Context, private val probe: MediaProbe) {

  /** Verdicts from `Format`s rebuilt from the stored `ProbeTrack` facts. No file I/O. */
  fun checkFacts(tracks: List<Map<String, Any?>>): Map<String, Any?> {
    val start = System.nanoTime()
    val verdicts = evaluate(tracks.map { t -> t.index() to TrackFacts.fromFacts(t) })
    return mapOf(
      "verdicts" to verdicts,
      "wallMs" to elapsedMs(start),
    )
  }

  fun checkLive(uri: String, tracks: List<Map<String, Any?>>): Map<String, Any?> {
    val start = System.nanoTime()

    // live: the real Formats of a fresh extraction.
    val liveFormats = probe.retrieve(uri).tracks.associateBy { it.index }
    val live = evaluate(tracks.map { t -> t.index() to liveFormats[t.index()]?.format })

    // fromFacts: Formats rebuilt from the stored ProbeTrack fields only (no file I/O).
    val fromFacts = evaluate(tracks.map { t -> t.index() to TrackFacts.fromFacts(t) })

    return mapOf(
      "live" to live,
      "fromFacts" to fromFacts,
      "wallMs" to elapsedMs(start),
    )
  }

  private fun Map<String, Any?>.index(): Int = this["index"].asIntOrNull() ?: -1

  /** Verdict per (track index, format); a null format (track missing in the re-read) is 'unsupported-type'. */
  private fun evaluate(items: List<Pair<Int, Format?>>): List<Map<String, Any?>> {
    return onLooperThread {
      val handler = Handler(requireNotNull(android.os.Looper.myLooper()))
      val renderers: Array<Renderer> = DefaultRenderersFactory(context).createRenderers(
        handler,
        object : VideoRendererEventListener {},
        object : AudioRendererEventListener {},
        object : TextOutput {
          override fun onCues(cueGroup: CueGroup) {}
        },
        object : MetadataOutput {
          override fun onMetadata(metadata: Metadata) {}
        },
      )
      try {
        items.map { (index, format) ->
          verdict(index, format, renderers)
        }
      } finally {
        renderers.forEach { it.release() }
      }
    }
  }

  private fun verdict(index: Int, format: Format?, renderers: Array<Renderer>): Map<String, Any?> {
    var best = C.FORMAT_UNSUPPORTED_TYPE
    if (format != null) {
      val trackType = MimeTypes.getTrackType(format.sampleMimeType)
      for (renderer in renderers) {
        if (renderer.trackType != trackType) continue
        val support = try {
          RendererCapabilities.getFormatSupport(renderer.capabilities.supportsFormat(format))
        } catch (e: Exception) {
          // ExoPlaybackException from a renderer that cannot evaluate this format.
          logW("supportsFormat threw for ${format.sampleMimeType}", e)
          C.FORMAT_UNSUPPORTED_TYPE
        }
        if (support > best) best = support
      }
    }
    val m = LinkedHashMap<String, Any?>()
    m["index"] = index
    m["support"] = supportName(best)
    m["supported"] = best == C.FORMAT_HANDLED
    if (format != null) {
      DecoderPicker.pick(format)?.let {
        m["decoderName"] = it.name
        m["hardwareAccelerated"] = it.hardwareAccelerated
      }
    }
    return m
  }

  /** `C.FORMAT_*` ordering is numeric (HANDLED = 4 is best), so `max` picks the best renderer. */
  private fun supportName(support: Int): String = when (support) {
    C.FORMAT_HANDLED -> "handled"
    C.FORMAT_EXCEEDS_CAPABILITIES -> "exceeds-capabilities"
    C.FORMAT_UNSUPPORTED_DRM -> "unsupported-drm"
    C.FORMAT_UNSUPPORTED_SUBTYPE -> "unsupported-subtype"
    else -> "unsupported-type"
  }

  /**
   * Renderers want a thread with a Looper (they take a `Handler` for their event listeners, and
   * the video renderer touches `Choreographer`/display services), as they do inside ExoPlayer.
   * Run [block] on a fresh `HandlerThread` and wait for it, so neither the JS nor the main thread
   * is involved.
   */
  private fun <T> onLooperThread(block: () -> T): T {
    val thread = HandlerThread("ZiboSupportCheck")
    thread.start()
    try {
      val task = FutureTask(Callable { block() })
      Handler(thread.looper).post(task)
      return try {
        task.get()
      } catch (e: java.util.concurrent.ExecutionException) {
        throw (e.cause ?: e)
      }
    } finally {
      thread.quitSafely()
    }
  }
}
