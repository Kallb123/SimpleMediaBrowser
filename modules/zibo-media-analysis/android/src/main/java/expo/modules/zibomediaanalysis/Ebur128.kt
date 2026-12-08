package expo.modules.zibomediaanalysis

/**
 * JNI surface of the vendored libebur128 (cpp/libebur128, v1.2.6) via cpp/ebur128_jni.c.
 * Handles are `ebur128_state*` pointers; 0 is "no state". Methods are instance methods of this
 * singleton, so the C side receives a `jobject` (not a `jclass`) as its second argument.
 */
internal object Ebur128Jni {
  init {
    System.loadLibrary("zibo_ebur128")
  }

  /** Integrated + LRA + sample peak, plus true peak when [truePeak]. Returns 0 on failure. */
  external fun create(channels: Int, sampleRate: Int, truePeak: Boolean): Long
  external fun destroy(handle: Long)

  /** Adds [frames] interleaved frames from the start of [samples]. Returns 0 on success. */
  external fun addFramesFloat(handle: Long, samples: FloatArray, frames: Int): Int

  /** Gated integrated loudness in LUFS; -Infinity when everything is below the gate, NaN on error. */
  external fun loudnessGlobal(handle: Long): Double

  /** Integrated loudness over several states as if their audio were one stream. */
  external fun loudnessGlobalMultiple(handles: LongArray): Double
  external fun loudnessRange(handle: Long): Double
  external fun loudnessRangeMultiple(handles: LongArray): Double

  /** Linear true peak (1.0 = 0 dBTP) of one channel; NaN on error. */
  external fun truePeak(handle: Long, channel: Int): Double

  /** Linear sample peak (1.0 = 0 dBFS) of one channel; NaN on error. */
  external fun samplePeak(handle: Long, channel: Int): Double
}

/**
 * One EBU R128 / ITU-R BS.1770-4 measurement (meter B). Feed interleaved float frames, read
 * loudness and peaks. Not thread-safe.
 */
internal class Ebur128(val channels: Int, val sampleRate: Int, val truePeak: Boolean) : AutoCloseable {
  internal var handle: Long = Ebur128Jni.create(channels, sampleRate, truePeak)
    private set

  init {
    check(handle != 0L) { "ebur128_init failed ($channels ch, $sampleRate Hz)" }
  }

  fun addFrames(interleaved: FloatArray, frames: Int) {
    val rc = Ebur128Jni.addFramesFloat(handle, interleaved, frames)
    check(rc == 0) { "ebur128_add_frames_float failed ($rc)" }
  }

  /** Integrated LUFS of this state alone (may be -Infinity or NaN). */
  fun loudnessGlobal(): Double = Ebur128Jni.loudnessGlobal(handle)

  fun loudnessRange(): Double = Ebur128Jni.loudnessRange(handle)

  /** Highest true peak over all channels, linear; NaN when the state was made without true peak. */
  fun truePeakLinear(): Double = if (truePeak) maxOverChannels { Ebur128Jni.truePeak(handle, it) } else Double.NaN

  /** Highest sample peak over all channels, linear. */
  fun samplePeakLinear(): Double = maxOverChannels { Ebur128Jni.samplePeak(handle, it) }

  private inline fun maxOverChannels(read: (Int) -> Double): Double {
    var peak = 0.0
    for (c in 0 until channels) {
      val v = read(c)
      if (!v.isNaN() && v > peak) peak = v
    }
    return peak
  }

  override fun close() {
    if (handle != 0L) {
      Ebur128Jni.destroy(handle)
      handle = 0L
    }
  }

  companion object {
    /**
     * Integrated loudness across [states], from `ebur128_loudness_global_multiple`. This is not
     * the average of the per-window LUFS values: it pools every window's gating blocks and
     * applies the -70 LUFS absolute and -10 LU relative gates once over the pool, which is what
     * measuring one long stream would do. That is why sampled mode keeps one state per window
     * instead of one state fed several disjoint stretches (which would also smear the 400 ms
     * blocks across the seams).
     */
    fun loudnessGlobalMultiple(states: List<Ebur128>): Double =
      Ebur128Jni.loudnessGlobalMultiple(LongArray(states.size) { states[it].handle })

    /** Loudness range over [states] pooled the same way (needs >= 3 s of audio in total). */
    fun loudnessRangeMultiple(states: List<Ebur128>): Double =
      Ebur128Jni.loudnessRangeMultiple(LongArray(states.size) { states[it].handle })
  }
}
