# zibo-media-analysis

Local Expo module (Android only, Kotlin) behind **library analysis**: probe a media file, ask
Media3 whether this device can play each track, run a short real decode, and measure loudness.
It started as the **M0 feasibility spike** of `docs/library-analysis-plan.md` for the Analysis lab
screen (`src/app/analysislab.tsx`). Since **M1**, `probe`, `fileStat`, `checkSupport` (facts only),
`decodeTest`, `deviceProfile` and `cancel` are the production API the analysis service builds on;
`checkSupportLive`, the loudness meters and `setKeepScreenOn` serve the lab (the ebur128 meter
becomes production in M5). The TypeScript contract is `index.ts`; it returns `null` from
`requireOptionalNativeModule` on iOS, web, Expo Go and in Jest, and callers must treat that as
"lab unavailable".

Native code is compiled by the normal Android build (`expo run:android` / EAS); there is no
config plugin, autolinking picks the module up from `modules/` via `expo-module.config.json`.

## What each function does

| Function | Built on |
|---|---|
| `deviceProfile()` | `Build`, `MediaCodecList(REGULAR_CODECS)` (decoders only), display HDR types, `AudioManager.getDevices`, `MediaLibraryInfo.VERSION`; `profileHash` = SHA-256 of fingerprint + decoder list + HDR types |
| `probe(uri)` | Media3 `MetadataRetriever` on `MediaItem.fromUri(uri)`: the same `DefaultMediaSourceFactory` path ExoPlayer (expo-video) takes, 20 s timeout |
| `fileStat(uri)` | Size (`OpenableColumns.SIZE`) and last-modified time (`DocumentsContract.Document.COLUMN_LAST_MODIFIED`) in one provider query, or `java.io.File` for file://. `probe` returns the same two fields. They make up the stored fingerprint (M2) |
| `checkSupport(tracks)` | ExoPlayer's own renderers (`DefaultRenderersFactory.createRenderers`) and `RendererCapabilities.supportsFormat`, i.e. the check behind expo-video's `isSupported`, on `Format`s rebuilt from the stored `ProbeTrack` facts. No file I/O |
| `checkSupportLive(uri, tracks)` | Lab only: the same check on the real `Format`s of a fresh extraction (`live`) next to the facts-only verdicts (`fromFacts`), so the lab can spot a fact the rebuild is missing |
| `decodeTest(uri, opts)` | `MediaExtractorCompat` + `MediaCodec`: about 2 s of audio (peak, all-zero check) and about 1 s of video into a `PRIVATE`-format `ImageReader` (takes 10-bit output too), 10 s cap each. A video seek that lands more than 15 s before the start (no seek index) renders from where it landed; running out of time before reaching the start is `inconclusive`, not a failure. A codec the system takes back mid-test (`ERROR_RECLAIMED`) is reported as `reclaimed`, also not a failure |
| `measureLoudness(uri, opts)` | Meter B: the same `MediaCodec` decoders -> float PCM -> vendored **libebur128** over JNI. Full track or sampled windows |
| `measureLoudnessFfmpeg(uri, opts)` | Meter C: FFmpegKit `-af ebur128=peak=sample+true`. Only in builds with the FFmpeg flag, otherwise rejects `ERR_FFMPEG_UNAVAILABLE` |
| `cancel()` | Cooperative: the running call rejects with `ERR_CANCELLED` at its next checkpoint |

Expected failures (unreadable file, decoder error, ...) come back inside the result objects
(`ok: false` / `error`), never as rejections.

A verdict is Media3's `C.FormatSupport`, not "will it play". The rule for that lives in TypeScript
(`isTrackPlayable` in `src/scripts/analysisLab.ts`): `handled` plays, and `exceeds-capabilities`
plays for audio only (an MP2 track rated so plays on the Fire HD; 10-bit HEVC and AV1 video rated
so do not). `selectedTrack` picks the track the player will try, which is the one to decode-test
and measure.

## Optional FFmpeg build (meter C)

Off by default, so normal builds ship no FFmpeg and carry no LGPL obligations. Enable with either:

- environment variable `ZIBO_ANALYSIS_FFMPEG=1` (the `analysis-lab` EAS profile sets it), or
- Gradle property `ziboAnalysisFfmpeg=true`.

When on, `android/build.gradle` adds `src/ffmpeg/java` to the source set and the dependency
`dev.ffmpegkit-maintained:ffmpeg:7.1.7` (community fork of FFmpegKit, Java package
`com.arthenica.ffmpegkit`). Main code finds the implementation with `Class.forName`, so
`deviceProfile().ffmpegAvailable` is simply "the class loaded". That AAR contains `arm64-v8a`
and `x86_64` only (no `armeabi-v7a`, no `x86`) and has minSdk 24.

## Vendored libebur128

`android/src/main/cpp/libebur128/` is an unmodified copy of libebur128 v1.2.6 (MIT), see the
README there for the commit. `android/src/main/cpp/CMakeLists.txt` builds it with the JNI shim
`ebur128_jni.c` into `libzibo_ebur128.so` (C only, no STL). ABIs follow `reactNativeArchitectures`
like the other CMake libraries in the app.

## Layout

```
index.ts                         TypeScript contract
expo-module.config.json          autolinking entry (android only)
android/build.gradle
android/src/main/java/expo/modules/zibomediaanalysis/
  ZiboMediaAnalysisModule.kt     Expo module: worker pool, promise handling, cancel
  DeviceProfile.kt  MediaProbe.kt  SupportChecker.kt  TrackFacts.kt
  DecodeTester.kt  AudioPcmDecoder.kt  ExtractorSupport.kt
  LoudnessMeter.kt  Ebur128.kt  FfmpegMeter.kt (interface + loader)
android/src/main/cpp/            CMake, JNI shim, vendored libebur128
android/src/ffmpeg/java/...      FFmpegKit implementation, compiled only with the flag
```
