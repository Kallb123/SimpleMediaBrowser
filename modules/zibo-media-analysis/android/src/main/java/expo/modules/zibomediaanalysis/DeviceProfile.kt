package expo.modules.zibomediaanalysis

import android.content.Context
import android.hardware.display.DisplayManager
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.MediaCodecList
import android.os.Build
import android.os.Process
import android.view.Display
import androidx.media3.common.MediaLibraryInfo
import java.security.MessageDigest

/**
 * `deviceProfile()`: what this device can decode and show, plus a hash that changes when any of
 * it does (OS update, different TV on the HDMI port, ...). Mirrors `DeviceProfile` in index.ts.
 */
internal object DeviceProfileBuilder {
  fun build(context: Context, ffmpegAvailable: Boolean): Map<String, Any?> {
    val decoders = readDecoders()
    val display = readDisplay(context)
    val outputs = readAudioOutputs(context)

    return mapOf(
      "profileHash" to profileHash(decoders, display.hdrTypes),
      "fingerprint" to Build.FINGERPRINT,
      "manufacturer" to Build.MANUFACTURER,
      "model" to Build.MODEL,
      "sdkInt" to Build.VERSION.SDK_INT,
      "supportedAbis" to Build.SUPPORTED_ABIS.toList(),
      "is64BitProcess" to Process.is64Bit(),
      "decoders" to decoders.map { it.toMap() },
      "display" to mapOf(
        "hdrTypes" to display.hdrTypes,
        "widthPx" to display.widthPx,
        "heightPx" to display.heightPx,
        "refreshRate" to display.refreshRate,
      ),
      "audioOutputs" to outputs,
      "media3Version" to MediaLibraryInfo.VERSION,
      "ffmpegAvailable" to ffmpegAvailable,
    )
  }

  private class Decoder(
    val name: String,
    val types: List<String>,
    val hardwareAccelerated: Boolean?,
    val softwareOnly: Boolean?,
    val alias: Boolean?,
  ) {
    fun toMap(): Map<String, Any?> {
      val m = LinkedHashMap<String, Any?>()
      m["name"] = name
      m["types"] = types
      // Flags exist from API 29; leave the keys out before that so JS sees `undefined`.
      hardwareAccelerated?.let { m["hardwareAccelerated"] = it }
      softwareOnly?.let { m["softwareOnly"] = it }
      alias?.let { m["alias"] = it }
      return m
    }
  }

  /** Decoders only: `MediaCodecList.REGULAR_CODECS` also lists encoders, which playback never uses. */
  private fun readDecoders(): List<Decoder> {
    val infos = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
    return infos
      .filter { !it.isEncoder }
      .map { info ->
        val api29 = Build.VERSION.SDK_INT >= 29
        Decoder(
          name = info.name,
          types = info.supportedTypes.toList(),
          hardwareAccelerated = if (api29) info.isHardwareAccelerated else null,
          softwareOnly = if (api29) info.isSoftwareOnly else null,
          alias = if (api29) info.isAlias else null,
        )
      }
  }

  private class DisplayInfo(
    val hdrTypes: List<String>,
    val widthPx: Int,
    val heightPx: Int,
    val refreshRate: Double,
  )

  @Suppress("DEPRECATION")
  private fun readDisplay(context: Context): DisplayInfo {
    val dm = context.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager
    val display = dm?.getDisplay(Display.DEFAULT_DISPLAY)
      ?: return DisplayInfo(emptyList(), 0, 0, 0.0)

    // API 34 moved HDR support onto Display.Mode; the old Display.getHdrCapabilities() is
    // deprecated there but still the only source on API 24..33.
    val rawTypes: IntArray = if (Build.VERSION.SDK_INT >= 34) {
      display.mode.supportedHdrTypes
    } else {
      display.hdrCapabilities?.supportedHdrTypes ?: IntArray(0)
    }
    val hdrTypes = rawTypes.toList().mapNotNull {
      when (it) {
        Display.HdrCapabilities.HDR_TYPE_HDR10 -> "hdr10"
        Display.HdrCapabilities.HDR_TYPE_HLG -> "hlg"
        Display.HdrCapabilities.HDR_TYPE_DOLBY_VISION -> "dolby-vision"
        Display.HdrCapabilities.HDR_TYPE_HDR10_PLUS -> "hdr10-plus"
        else -> null
      }
    }.distinct().sorted()

    val mode = display.mode
    return DisplayInfo(
      hdrTypes = hdrTypes,
      widthPx = mode.physicalWidth,
      heightPx = mode.physicalHeight,
      refreshRate = display.refreshRate.toDouble(),
    )
  }

  private fun readAudioOutputs(context: Context): List<Map<String, Any?>> {
    val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return emptyList()
    return am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { d ->
      val m = LinkedHashMap<String, Any?>()
      m["type"] = audioDeviceTypeName(d.type)
      val product = d.productName?.toString()
      if (!product.isNullOrBlank()) m["productName"] = product
      m["encodings"] = d.encodings.map { audioEncodingName(it) }
      m
    }
  }

  private fun audioDeviceTypeName(type: Int): String = when (type) {
    AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "builtin-earpiece"
    AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "builtin-speaker"
    AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE -> "builtin-speaker-safe"
    AudioDeviceInfo.TYPE_WIRED_HEADSET -> "wired-headset"
    AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "wired-headphones"
    AudioDeviceInfo.TYPE_LINE_ANALOG -> "line-analog"
    AudioDeviceInfo.TYPE_LINE_DIGITAL -> "line-digital"
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "bluetooth-sco"
    AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> "bluetooth-a2dp"
    AudioDeviceInfo.TYPE_HDMI -> "hdmi"
    AudioDeviceInfo.TYPE_HDMI_ARC -> "hdmi-arc"
    AudioDeviceInfo.TYPE_HDMI_EARC -> "hdmi-earc"
    AudioDeviceInfo.TYPE_USB_DEVICE -> "usb"
    AudioDeviceInfo.TYPE_USB_ACCESSORY -> "usb-accessory"
    AudioDeviceInfo.TYPE_USB_HEADSET -> "usb-headset"
    AudioDeviceInfo.TYPE_DOCK -> "dock"
    AudioDeviceInfo.TYPE_AUX_LINE -> "aux-line"
    AudioDeviceInfo.TYPE_IP -> "ip"
    AudioDeviceInfo.TYPE_BUS -> "bus"
    AudioDeviceInfo.TYPE_HEARING_AID -> "hearing-aid"
    AudioDeviceInfo.TYPE_BLE_HEADSET -> "ble-headset"
    AudioDeviceInfo.TYPE_BLE_SPEAKER -> "ble-speaker"
    AudioDeviceInfo.TYPE_BLE_BROADCAST -> "ble-broadcast"
    AudioDeviceInfo.TYPE_TELEPHONY -> "telephony"
    AudioDeviceInfo.TYPE_REMOTE_SUBMIX -> "remote-submix"
    else -> "type-$type"
  }

  /** `AudioFormat.ENCODING_*` constant name without the prefix; unknown values become `ENCODING_<n>`. */
  private fun audioEncodingName(encoding: Int): String = when (encoding) {
    AudioFormat.ENCODING_PCM_8BIT -> "PCM_8BIT"
    AudioFormat.ENCODING_PCM_16BIT -> "PCM_16BIT"
    AudioFormat.ENCODING_PCM_24BIT_PACKED -> "PCM_24BIT_PACKED"
    AudioFormat.ENCODING_PCM_32BIT -> "PCM_32BIT"
    AudioFormat.ENCODING_PCM_FLOAT -> "PCM_FLOAT"
    AudioFormat.ENCODING_AC3 -> "AC3"
    AudioFormat.ENCODING_E_AC3 -> "E_AC3"
    AudioFormat.ENCODING_E_AC3_JOC -> "E_AC3_JOC"
    AudioFormat.ENCODING_AC4 -> "AC4"
    AudioFormat.ENCODING_DTS -> "DTS"
    AudioFormat.ENCODING_DTS_HD -> "DTS_HD"
    AudioFormat.ENCODING_DOLBY_TRUEHD -> "DOLBY_TRUEHD"
    AudioFormat.ENCODING_DOLBY_MAT -> "DOLBY_MAT"
    AudioFormat.ENCODING_IEC61937 -> "IEC61937"
    AudioFormat.ENCODING_MP3 -> "MP3"
    AudioFormat.ENCODING_AAC_LC -> "AAC_LC"
    AudioFormat.ENCODING_AAC_HE_V1 -> "AAC_HE_V1"
    AudioFormat.ENCODING_AAC_HE_V2 -> "AAC_HE_V2"
    AudioFormat.ENCODING_AAC_ELD -> "AAC_ELD"
    AudioFormat.ENCODING_AAC_XHE -> "AAC_XHE"
    AudioFormat.ENCODING_OPUS -> "OPUS"
    else -> "ENCODING_$encoding"
  }

  /** SHA-256 hex over the fingerprint, the sorted `name:types` decoder lines and the HDR types. */
  private fun profileHash(decoders: List<Decoder>, hdrTypes: List<String>): String {
    val sb = StringBuilder()
    sb.append(Build.FINGERPRINT).append('\n')
    decoders
      .map { it.name + ":" + it.types.sorted().joinToString(",") }
      .sorted()
      .forEach { sb.append(it).append('\n') }
    sb.append("hdr:").append(hdrTypes.sorted().joinToString(","))
    val digest = MessageDigest.getInstance("SHA-256").digest(sb.toString().toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it) }
  }
}
