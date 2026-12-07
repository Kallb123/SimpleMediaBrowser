package expo.modules.zibomediaanalysis

import android.content.Context
import android.media.MediaCodec
import android.media.MediaFormat
import android.net.Uri
import android.os.Build
import androidx.media3.common.Format
import androidx.media3.exoplayer.MediaExtractorCompat

/**
 * Shared plumbing for the MediaCodec-based tests (decodeTest, measureLoudness).
 *
 * `MediaExtractorCompat` is Media3's drop-in for the platform `MediaExtractor`, built on the same
 * container parsers as ExoPlayer, so the samples fed to MediaCodec here are the ones the player
 * would feed it, and containers the platform MediaExtractor mishandles (some MKV/TS) still work.
 */
internal object ExtractorSupport {

  /**
   * Opens [uri] (content://, file:// or a plain path). The caller must `release()` the result.
   *
   * Deliberately `setDataSource(Uri, offset)`, which reads through the constructor's
   * `DefaultDataSource` (`ContentDataSource` for content://), the same data source ExoPlayer uses.
   * Do NOT use `setDataSource(Context, Uri, headers)`: for a content:// URI it opens an
   * AssetFileDescriptor in a try-with-resources and closes it as soon as the headers are parsed,
   * so every later sample read fails with a bad descriptor, which `MediaExtractorCompat` swallows
   * as "end of input". The M0 run on a Pixel 6 decoded zero samples from every file because of it.
   */
  fun open(context: Context, uri: String): MediaExtractorCompat {
    val extractor = MediaExtractorCompat(context)
    try {
      extractor.setDataSource(Uri.parse(uri), 0L)
    } catch (e: Throwable) {
      extractor.release()
      throw e
    }
    return extractor
  }

  /** Extractor track index of the [kindIndex]-th track whose MIME starts with [mimePrefix], or -1. */
  fun findTrack(extractor: MediaExtractorCompat, mimePrefix: String, kindIndex: Int): Int {
    var seen = 0
    for (i in 0 until extractor.trackCount) {
      val mime = extractor.getTrackFormat(i).getString(MediaFormat.KEY_MIME) ?: continue
      if (mime.startsWith(mimePrefix)) {
        if (seen == kindIndex) return i
        seen++
      }
    }
    return -1
  }

  fun durationUs(format: MediaFormat): Long =
    if (format.containsKey(MediaFormat.KEY_DURATION)) format.getLong(MediaFormat.KEY_DURATION) else -1L

  /** A Media3 `Format` carrying just what decoder selection needs, built from an extractor `MediaFormat`. */
  fun toExoFormat(f: MediaFormat): Format {
    val b = Format.Builder().setSampleMimeType(f.getString(MediaFormat.KEY_MIME))
    if (f.containsKey(MediaFormat.KEY_WIDTH)) b.setWidth(f.getInteger(MediaFormat.KEY_WIDTH))
    if (f.containsKey(MediaFormat.KEY_HEIGHT)) b.setHeight(f.getInteger(MediaFormat.KEY_HEIGHT))
    if (f.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) b.setChannelCount(f.getInteger(MediaFormat.KEY_CHANNEL_COUNT))
    if (f.containsKey(MediaFormat.KEY_SAMPLE_RATE)) b.setSampleRate(f.getInteger(MediaFormat.KEY_SAMPLE_RATE))
    if (Build.VERSION.SDK_INT >= 29 && f.containsKey(MediaFormat.KEY_CODECS_STRING)) {
      b.setCodecs(f.getString(MediaFormat.KEY_CODECS_STRING))
    }
    return b.build()
  }

  /**
   * Creates the decoder for [format]: the one Media3's selection picks (see [DecoderPicker]),
   * falling back to `MediaCodec.createDecoderByType`. Returns the codec; its `name` is the result.
   * When the pick came from the Dolby Vision fallback the format's MIME is switched to the
   * fallback MIME so the chosen decoder accepts it.
   */
  fun createDecoder(format: MediaFormat): MediaCodec {
    val mime = requireNotNull(format.getString(MediaFormat.KEY_MIME)) { "Track has no MIME type" }
    val choice = DecoderPicker.pick(toExoFormat(format))
    if (choice != null) {
      try {
        val codec = MediaCodec.createByCodecName(choice.name)
        if (choice.mimeType != mime) format.setString(MediaFormat.KEY_MIME, choice.mimeType)
        return codec
      } catch (e: Exception) {
        logW("createByCodecName(${choice.name}) failed, falling back to createDecoderByType", e)
      }
    }
    return MediaCodec.createDecoderByType(mime)
  }
}
