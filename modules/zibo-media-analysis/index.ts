/**
 * zibo-media-analysis: the local Expo module behind library analysis (docs/library-analysis-plan.md).
 *
 * Production API (what `LibraryAnalysisService` uses): `probe`, `fileStat`, `checkSupport` (stored
 * facts only, no file I/O), `decodeTest`, `deviceProfile`, `cancel`, `setKeepScreenOn`, since M5
 * `measureLoudness` (meter B, sampled) and, since M8, the screen-off `*BackgroundWork` calls. The rest (`checkSupportLive`, the FFmpeg meter) is there for the Analysis lab
 * screen (src/app/analysislab.tsx).
 *
 * Android only. On any other platform, or a build without the module (Expo Go, web, Jest),
 * `ZiboMediaAnalysis` is null and callers must say the lab is unavailable.
 */
import { requireOptionalNativeModule } from 'expo';

/** What one decoder on this device advertises (`MediaCodecList.REGULAR_CODECS`). */
export interface DecoderInfo {
  name: string;
  /** MIME types it decodes. */
  types: string[];
  /** API 29+: `isHardwareAccelerated`; undefined before. */
  hardwareAccelerated?: boolean;
  /** API 29+: `isSoftwareOnly`; undefined before. */
  softwareOnly?: boolean;
  /** API 29+: `isAlias`; undefined before. */
  alias?: boolean;
}

/** An audio output the system can route to right now (`AudioManager.getDevices(GET_DEVICES_OUTPUTS)`). */
export interface AudioOutputInfo {
  /** Readable type, e.g. 'builtin-speaker', 'hdmi', 'bluetooth-a2dp', 'usb', or `type-<n>`. */
  type: string;
  productName?: string;
  /** `AudioFormat.ENCODING_*` names it accepts, e.g. ['PCM_16BIT', 'AC3', 'E_AC3']. Empty = unknown/any PCM. */
  encodings: string[];
}

/** Identifies the device's decoding and display capabilities; a change means verdicts are stale. */
export interface DeviceProfile {
  /** Stable hash of fingerprint + decoder list + HDR capabilities (hex). */
  profileHash: string;
  /** `Build.FINGERPRINT`. */
  fingerprint: string;
  manufacturer: string;
  model: string;
  sdkInt: number;
  /** `Build.SUPPORTED_ABIS`, most preferred first. */
  supportedAbis: string[];
  /** True when the process runs 64-bit (`Process.is64Bit()`). */
  is64BitProcess: boolean;
  decoders: DecoderInfo[];
  display: {
    /** 'hdr10' | 'hlg' | 'dolby-vision' | 'hdr10-plus' present on the default display. */
    hdrTypes: string[];
    widthPx: number;
    heightPx: number;
    refreshRate: number;
  };
  audioOutputs: AudioOutputInfo[];
  /** `MediaLibraryInfo.VERSION`. */
  media3Version: string;
  /** Whether this build carries the optional FFmpegKit meter (the `ZIBO_ANALYSIS_FFMPEG` build flag). */
  ffmpegAvailable: boolean;
}

export type TrackKind = 'video' | 'audio' | 'subtitle' | 'other';
export type ColorTransfer = 'sdr' | 'pq' | 'hlg' | 'unknown';

/** Device-independent facts about one track, from Media3's own extractors. */
export interface ProbeTrack {
  /** Position across the whole file, in the order Media3 lists the track groups (group-major). */
  index: number;
  kind: TrackKind;
  /** Position among tracks of the same kind (0 = first audio track). decodeTest / measureLoudness take this. */
  kindIndex: number;
  /** `Format.sampleMimeType`, e.g. 'video/hevc', 'audio/ac3', 'application/x-subrip'. */
  mimeType: string;
  /** `Format.containerMimeType`, when set. */
  containerMimeType?: string;
  /** `Format.codecs` (RFC 6381), e.g. 'hvc1.2.4.L120.B0'. */
  codecs?: string;
  language?: string;
  label?: string;
  /** `C.SELECTION_FLAG_DEFAULT`. */
  isDefault: boolean;
  /** `C.SELECTION_FLAG_FORCED`. */
  isForced: boolean;
  width?: number;
  height?: number;
  frameRate?: number;
  colorTransfer?: ColorTransfer;
  channels?: number;
  sampleRate?: number;
  /** `Format.bitrate` (or average/peak), bits per second. */
  bitrate?: number;
}

/** `fileStat(uri)`: the parts of the stored fingerprint. Either is absent when the provider doesn't say. */
export interface FileStat {
  sizeBytes?: number;
  lastModifiedMs?: number;
}

export type ProbeError = 'unreadable' | 'unsupported-container' | 'timeout' | 'other';

export interface ProbeResult {
  ok: boolean;
  error?: ProbeError;
  errorMessage?: string;
  /** Container MIME type when Media3 reports one (e.g. 'video/x-matroska'), else a guess from the extension. */
  container?: string;
  durationSeconds?: number;
  tracks: ProbeTrack[];
  /** File size in bytes, when the provider reports it (also on a failed probe). */
  sizeBytes?: number;
  /** Last-modified time (ms since the epoch), when the provider reports it (also on a failed probe). */
  lastModifiedMs?: number;
  /** Wall time the probe took, milliseconds. */
  wallMs: number;
}

/** Media3 `RendererCapabilities` format support, as ExoPlayer itself computes it. */
export type FormatSupport =
  | 'handled'
  | 'exceeds-capabilities'
  | 'unsupported-drm'
  | 'unsupported-subtype'
  | 'unsupported-type';

export interface TrackSupport {
  /** `ProbeTrack.index`. */
  index: number;
  support: FormatSupport;
  /**
   * True only for 'handled'. This is the same rule as expo-video's `VideoTrack.isSupported`
   * (`Tracks.Group.isTrackSupported(i)`), so the two should agree; the lab compares them.
   *
   * It is not "will it play": ExoPlayer's track selector still plays an 'exceeds-capabilities'
   * track when nothing better is there. Whether that works depends on the kind (M0, Fire HD): an
   * MP2 audio track rated so plays, a 10-bit HEVC video track rated so fails. Use
   * `isTrackPlayable` (src/scripts/analysisLab.ts) for predictions.
   */
  supported: boolean;
  /** Name of the decoder Media3 would pick, when it found one. */
  decoderName?: string;
  hardwareAccelerated?: boolean;
}

/** `checkSupport(tracks)`: verdicts from the stored facts alone. */
export interface CheckSupportFactsResult {
  verdicts: TrackSupport[];
  wallMs: number;
}

/** `checkSupportLive(uri, tracks)` (lab only). */
export interface CheckSupportResult {
  /** Verdicts from the real Media3 `Format` objects of the probe (re-extracted, so this does file I/O). */
  live: TrackSupport[];
  /**
   * Verdicts from `Format`s rebuilt from the `ProbeTrack` facts alone, exactly what
   * `checkSupport` returns. Any disagreement with `live` means the stored facts are missing a
   * field that matters.
   */
  fromFacts: TrackSupport[];
  wallMs: number;
}

export interface DecodeTestOptions {
  /** `ProbeTrack.kindIndex` of the audio track; omit to skip audio. */
  audioTrack?: number;
  /** `ProbeTrack.kindIndex` of the video track; omit to skip video. */
  videoTrack?: number;
  /** Audio seconds to decode (default 2). Video always decodes about 1 s. */
  audioSeconds?: number;
  /** Where to start, seconds (default: 10 % of the duration, capped at 60 s). */
  startSeconds?: number;
}

export interface DecodeStreamResult {
  ok: boolean;
  /**
   * Video only. Set with ok = false when the test ran out of time while the decoder was still
   * producing output, before it reached the test point: the test couldn't finish, which is not a
   * decode failure. (Running out of time after rendering frames gives ok = true with a low
   * realtimeFactor.)
   */
  inconclusive?: boolean;
  /**
   * Set with ok = false when the system took the codec back mid-test (`CodecException.ERROR_RECLAIMED`,
   * usually because the app went to the background). Says nothing about the file: retry later,
   * never record it as a decode failure (plan §3.4).
   */
  reclaimed?: boolean;
  decoderName?: string;
  errorMessage?: string;
  /** Content seconds decoded. */
  decodedSeconds: number;
  wallMs: number;
  /**
   * Steady-state decode speed: content seconds per wall second between the first and last output
   * buffer (pre-roll from the previous key frame included), so file opening and codec start-up
   * don't count. Falls back to decodedSeconds / (wallMs / 1000) with fewer than two outputs.
   */
  realtimeFactor: number;
}

export interface DecodeTestResult {
  audio?: DecodeStreamResult & {
    /** True when every decoded sample was exactly zero (a decoder that "works" but outputs silence). */
    allZero: boolean;
    /** Highest absolute sample, 0..1. */
    peak: number;
  };
  video?: DecodeStreamResult & {
    frames: number;
    frameRate?: number;
    /**
     * Where rendering started, seconds: the requested start, or where the seek landed when that
     * was far before it (a file without a seek index).
     */
    startSeconds?: number;
  };
  wallMs: number;
}

/** A stretch of the track to measure, seconds. */
export interface LoudnessWindow {
  startSeconds: number;
  durationSeconds: number;
}

export interface LoudnessOptions {
  /** `ProbeTrack.kindIndex` of the audio track. */
  audioTrack: number;
  /** Windows to measure (sampled mode). Omit or empty to measure the whole track (full mode). */
  windows?: LoudnessWindow[];
  /**
   * Also measure true peak (default false). It oversamples every sample 4x and is most of the
   * meter's CPU time; the plan needs it only for boost (M8). Applies to both meters.
   */
  truePeak?: boolean;
}

export interface LoudnessResult {
  ok: boolean;
  errorMessage?: string;
  /** Gated integrated loudness, ITU-R BS.1770-4. -Infinity becomes null over the bridge. */
  integratedLufs: number | null;
  /** True peak (ebur128 / FFmpeg 'peak=true'), dBTP. */
  truePeakDbtp: number | null;
  /** Sample peak, dBFS. */
  samplePeakDbfs: number | null;
  loudnessRangeLu: number | null;
  /** Std-dev of the per-window integrated loudness, LU; 0 for full mode or a single window. */
  spreadLu: number;
  analysedSeconds: number;
  durationSeconds: number;
  mode: 'sampled' | 'full';
  meter: 'ebur128' | 'ffmpeg';
  /** Decoder that produced the PCM ('ffmpeg' for the FFmpeg meter). */
  decoderName?: string;
  wallMs: number;
  /** Meter B only: milliseconds spent inside libebur128; wallMs minus this is decode and I/O. */
  meterMs?: number;
  /** Meter B only: milliseconds spent in the extractor reading samples; the rest of wallMs minus meterMs is the codec. */
  extractMs?: number;
  /** analysedSeconds / (wallMs / 1000). */
  realtimeFactor: number;
}

interface ZiboMediaAnalysisNative {
  deviceProfile(): Promise<DeviceProfile>;
  probe(contentUri: string): Promise<ProbeResult>;
  /** Size and last-modified time only (one provider query), to tell whether a stored probe is still current. */
  fileStat(contentUri: string): Promise<FileStat>;
  /** Media3's verdict per track from the stored facts. No file I/O, so it can rerun over the whole library when the device changes. */
  checkSupport(tracks: ProbeTrack[]): Promise<CheckSupportFactsResult>;
  /** Lab only: the verdicts from a fresh extraction of the file (`live`) next to `checkSupport`'s (`fromFacts`). */
  checkSupportLive(contentUri: string, tracks: ProbeTrack[]): Promise<CheckSupportResult>;
  decodeTest(contentUri: string, options: DecodeTestOptions): Promise<DecodeTestResult>;
  /** Meter B: MediaCodec decode + vendored libebur128. */
  measureLoudness(contentUri: string, options: LoudnessOptions): Promise<LoudnessResult>;
  /** Meter C: FFmpegKit `-af ebur128=peak=true`. Rejects when `ffmpegAvailable` is false. */
  measureLoudnessFfmpeg(contentUri: string, options: Omit<LoudnessOptions, 'audioTrack'> & { audioTrack?: number }): Promise<LoudnessResult>;
  /** Cooperative cancel: the running call rejects with code 'ERR_CANCELLED' at its next checkpoint. */
  cancel(): void;
  /** Keeps the screen on (window FLAG_KEEP_SCREEN_ON) while true; the lab sets it for a run. */
  setKeepScreenOn(on: boolean): void;
  /**
   * Screen-off analysis (M8): starts a foreground service with a progress notification and a
   * partial wake lock, plus the {@link BACKGROUND_TASK_KEY} headless JS task (so JS timers keep
   * running while the activity is paused). False when the system refused to start the service.
   */
  startBackgroundWork(content: BackgroundWorkContent): boolean;
  /** New notification text / progress for a held run. */
  updateBackgroundWork(content: BackgroundWorkContent): void;
  /** Ends the service, the wake lock and the headless task. Safe to call when nothing is held. */
  stopBackgroundWork(): void;
  /** `onBackgroundWorkStop`: the user pressed Stop on the notification, or the system's time limit ended the service. */
  addListener(event: 'onBackgroundWorkStop', listener: () => void): { remove(): void };
}

/** The analysis notification's text. `total` 0 shows an indeterminate bar. */
export interface BackgroundWorkContent {
  title: string;
  text: string;
  done?: number;
  total?: number;
}

/**
 * Key of the headless JS task the native side starts with {@link ZiboMediaAnalysisNative.startBackgroundWork}.
 * The app must register it (`AppRegistry.registerHeadlessTask`) with a task that resolves when the run lets go.
 */
export const BACKGROUND_TASK_KEY = 'ZiboLibraryAnalysis';

/** The native module, or null where it isn't built in. */
export const ZiboMediaAnalysis = requireOptionalNativeModule<ZiboMediaAnalysisNative>('ZiboMediaAnalysis');
