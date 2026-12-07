package expo.modules.zibomediaanalysis

import androidx.media3.common.C
import androidx.media3.common.ColorInfo
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.exoplayer.source.TrackGroupArray

/** A Media3 [Format] with the position bookkeeping the JS contract (`ProbeTrack`) needs. */
internal class IndexedFormat(
  val index: Int,
  val kind: String,
  val kindIndex: Int,
  val format: Format,
)

/**
 * Conversions between Media3 `Format`s and the plain-map `ProbeTrack` of index.ts.
 *
 * `fromFacts` goes the other way: it rebuilds a `Format` from only the fields stored in a
 * `ProbeTrack`, so `checkSupport` can be evaluated later without touching the file.
 */
internal object TrackFacts {

  fun kindOf(trackType: Int): String = when (trackType) {
    C.TRACK_TYPE_VIDEO -> "video"
    C.TRACK_TYPE_AUDIO -> "audio"
    C.TRACK_TYPE_TEXT -> "subtitle"
    else -> "other"
  }

  /**
   * Flattens track groups group-major (group 0's formats, then group 1's, ...), numbering each
   * track overall (`index`) and within its kind (`kindIndex`). A group is one logical track; for
   * the progressive files this app scans every group has exactly one format.
   */
  fun flatten(groups: TrackGroupArray): List<IndexedFormat> {
    val out = ArrayList<IndexedFormat>()
    val perKind = HashMap<String, Int>()
    for (g in 0 until groups.length) {
      val group = groups.get(g)
      for (f in 0 until group.length) {
        val format = group.getFormat(f)
        // The group's type is derived from its formats' MIME types; fall back to the format's
        // own MIME when a group has no usable type.
        val type = if (group.type != C.TRACK_TYPE_UNKNOWN) group.type else MimeTypes.getTrackType(format.sampleMimeType)
        val kind = kindOf(type)
        val kindIndex = perKind[kind] ?: 0
        perKind[kind] = kindIndex + 1
        out.add(IndexedFormat(out.size, kind, kindIndex, format))
      }
    }
    return out
  }

  fun colorTransferName(info: ColorInfo?): String = when (info?.colorTransfer) {
    C.COLOR_TRANSFER_ST2084 -> "pq"
    C.COLOR_TRANSFER_HLG -> "hlg"
    C.COLOR_TRANSFER_SDR, C.COLOR_TRANSFER_GAMMA_2_2, C.COLOR_TRANSFER_SRGB -> "sdr"
    else -> "unknown"
  }

  /**
   * `ProbeTrack` map for one track. Optional fields are left out (not null) when unset so that
   * they arrive in JS as `undefined`.
   *
   * Note on subtitles: since Media3 1.5 ExoPlayer parses text during extraction, so a subtitle
   * track can report `sampleMimeType = 'application/x-media3-cues'` with the original type
   * (e.g. 'application/x-subrip') in `codecs`. We report it as-is; the JS side shows both.
   */
  fun toMap(t: IndexedFormat): Map<String, Any?> {
    val f = t.format
    val m = LinkedHashMap<String, Any?>()
    m["index"] = t.index
    m["kind"] = t.kind
    m["kindIndex"] = t.kindIndex
    m["mimeType"] = f.sampleMimeType ?: ""
    f.containerMimeType?.let { m["containerMimeType"] = it }
    f.codecs?.let { m["codecs"] = it }
    f.language?.let { m["language"] = it }
    f.label?.let { m["label"] = it }
    m["isDefault"] = (f.selectionFlags and C.SELECTION_FLAG_DEFAULT) != 0
    m["isForced"] = (f.selectionFlags and C.SELECTION_FLAG_FORCED) != 0
    if (t.kind == "video") {
      if (f.width > 0) m["width"] = f.width
      if (f.height > 0) m["height"] = f.height
      if (f.frameRate > 0f) m["frameRate"] = f.frameRate.toDouble()
      m["colorTransfer"] = colorTransferName(f.colorInfo)
    }
    if (t.kind == "audio") {
      if (f.channelCount > 0) m["channels"] = f.channelCount
      if (f.sampleRate > 0) m["sampleRate"] = f.sampleRate
    }
    if (f.bitrate > 0) m["bitrate"] = f.bitrate
    return m
  }

  /**
   * Rebuilds a `Format` from the stored facts only. Whatever a real extractor puts on a Format
   * beyond these fields (initialization data, HDR static info, bit depth, max input size, ...)
   * is deliberately absent: if `checkSupport` then disagrees with the live verdict, the stored
   * facts are missing something that matters.
   */
  fun fromFacts(track: Map<String, Any?>): Format {
    val b = Format.Builder()
    (track["mimeType"] as? String)?.takeIf { it.isNotEmpty() }?.let { b.setSampleMimeType(it) }
    (track["containerMimeType"] as? String)?.let { b.setContainerMimeType(it) }
    (track["codecs"] as? String)?.let { b.setCodecs(it) }
    (track["language"] as? String)?.let { b.setLanguage(it) }
    (track["label"] as? String)?.let { b.setLabel(it) }

    var flags = 0
    if (track["isDefault"] == true) flags = flags or C.SELECTION_FLAG_DEFAULT
    if (track["isForced"] == true) flags = flags or C.SELECTION_FLAG_FORCED
    b.setSelectionFlags(flags)

    track["width"].asIntOrNull()?.let { b.setWidth(it) }
    track["height"].asIntOrNull()?.let { b.setHeight(it) }
    track["frameRate"].asDoubleOrNull()?.let { b.setFrameRate(it.toFloat()) }
    track["channels"].asIntOrNull()?.let { b.setChannelCount(it) }
    track["sampleRate"].asIntOrNull()?.let { b.setSampleRate(it) }
    track["bitrate"].asIntOrNull()?.let { b.setAverageBitrate(it) }
    colorInfoFromName(track["colorTransfer"] as? String)?.let { b.setColorInfo(it) }
    return b.build()
  }

  /** Approximate `ColorInfo` for a stored transfer name; HDR is assumed BT.2020 limited range. */
  private fun colorInfoFromName(name: String?): ColorInfo? = when (name) {
    "pq" -> hdrColorInfo(C.COLOR_TRANSFER_ST2084)
    "hlg" -> hdrColorInfo(C.COLOR_TRANSFER_HLG)
    "sdr" -> ColorInfo.SDR_BT709_LIMITED
    else -> null
  }

  private fun hdrColorInfo(transfer: Int): ColorInfo =
    ColorInfo.Builder()
      .setColorSpace(C.COLOR_SPACE_BT2020)
      .setColorRange(C.COLOR_RANGE_LIMITED)
      .setColorTransfer(transfer)
      .build()
}
