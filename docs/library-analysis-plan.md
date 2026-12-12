# Library Analysis — Playback Compatibility and Audio Normalisation

*First written 2026-08-09 (audio normalisation, v2.0.0) · Rewritten 2026-12-07 against
`main` @ `19ec83c` (v2.6.0, Expo SDK 55, RN 0.83), now that Zibo plays video and
audiobooks itself, and extended to cover
[issue 270](https://github.com/Kallb123/SimpleMediaBrowser/issues/270) (check playback
ahead of time).*

One background **library analysis** pass, with two optional parts. The user picks either
or both, and at least one:

- **Playback compatibility check** (issue 270): find out, before anyone presses play,
  which files won't play in-app on this device, or will play with something missing.
- **Audio normalisation**: make the whole library play at the same perceived loudness.

They share a native module, a work queue, persistence, rescan carry-over and the settings
page. Each part can ship on its own, and the compatibility check is the natural one to
ship first (§10).

---

## TL;DR

| Question | Short answer |
|---|---|
| **Why one pass for both?** | Both start by opening each file with the same Media3 extractors and device decoders the in-app player uses. Normalisation then decodes audio to measure it, and a decoded audio track is proof that the file isn't silent. Doing both in one pass reads each file once. |
| **What does the compatibility check find?** | Ranked per item. **Errors:** the file won't open, there is no playable video, or there is no playable audio. **Warnings:** subtitles that can't be shown, the preferred-language audio can't be played, may stutter, HDR the device can't show (§5). |
| **How?** | Read container headers, ask Media3 whether this device has a decoder for each track (the same question ExoPlayer asks when it loads a file), and optionally decode a second or two to confirm. Store the device-independent facts and recompute verdicts cheaply when the device changes. |
| **How is the level changed?** | `player.volume` on the in-app players. Exact, per item, nothing outside the app touched. Both players clamp to 0…1, so gain can only turn things down: the target sits near the quiet end of the library (§7). |
| **Own meter or ffmpeg?** | Compared in §4. **Recommendation: option B, `MediaCodec` + `libebur128`.** The compatibility check needs the `MediaCodec` path whatever happens, because only the device's own decoders can answer "will it play here". FFmpeg would be an addition, not a replacement. FFmpeg stays as the competitor in the M0 measurement bake-off. |
| **Does it modify files?** | No. |
| **External player?** | Neither part applies to it (§8.4). The compatibility check does make the fallback to it faster for known-bad files. |

---

## 1. What changed since the first version

The first plan assumed Zibo handed every file to VLC/MX Player. Most of it worked around
having no control over playback: setting the system volume before the intent and
restoring it, a deadband to limit how often that happened, and file-rewriting milestones
(ReplayGain tags, mp3gain-style patching, `loudnorm`) to bake gain in. With in-app
playback as the default:

| Earlier plan | Now |
|---|---|
| System-volume preset + restore + reference tracking | `player.volume = 10^(gainDb/20)` |
| Gain quantised to device volume steps | Exact |
| Deadband decided which items to touch | Every measured item gets its exact gain |
| Separate film / TV / audiobook targets | One video target, one audiobook target (§7.1) |
| File-level options to bake gain in | Dropped (§11) |
| ffmpeg question driven by file rewriting | About measurement only, and now shaped by the compatibility check (§4) |
| Normalisation only | A shared analysis pass that also covers issue 270 |

---

## 2. Design overview

```
                    ┌──────────────── one queue, one item at a time ───────────────┐
 scan finishes ──▶  │ 1. PROBE (both parts)   2. CHECK (compat)    3. DECODE        │
 new/changed files  │   open with Media3       ask Media3 which     compat: short   │
                    │   extractor, list        tracks this device   decode test     │
                    │   tracks + formats,      can decode → rank    norm: sampled   │
                    │   sidecar subtitles      issues (pure TS)     LUFS measure    │
                    └───────────────────────────────────────────────────────────────┘
                         facts (portable)       verdicts (per device)   loudness
                               │                       │                    │
                               ▼                       ▼                    ▼
                        badges · issues list · play-time fast path   planner → player.volume
```

- **Probe** reads headers only. It is needed by both parts: compatibility needs every
  track, and normalisation needs to know which audio track to measure and how long the
  file is.
- **Check** is a capability query against stored facts. No file I/O, so it can be redone
  for the whole library in seconds when the device changes.
- **Decode** is the only expensive stage. Its work depends on which parts are on (§3.3).

---

## 3. The shared pipeline

### 3.1 The native module

One local Expo module, `modules/zibo-media-analysis/` (Kotlin), using `media3-exoplayer`
(already a dependency through `expo-video`):

```ts
// modules/zibo-media-analysis/index.ts
/** Headers only: container, tracks, duration. No decoding. */
export function probe(contentUri: string): Promise<ProbeResult>;

/** Whether this device can decode each track, using Media3's decoder selection. No file I/O. */
export function checkSupport(tracks: ProbeTrack[]): Promise<TrackSupport[]>;

/** Decode a short stretch of the chosen tracks to prove the decoders really work. */
export function decodeTest(contentUri: string, opts: { audioTrack?: number; videoTrack?: number; seconds?: number }): Promise<DecodeTestResult>;

/** Integrated loudness of one audio track (§6). */
export function measureLoudness(contentUri: string, opts: { track: number; mode: 'sampled' | 'full' }): Promise<LoudnessResult>;

/** Identifies the device's decoding and display capabilities; changes ⇒ verdicts are stale. */
export function deviceProfile(): Promise<string>;

export function cancel(): void;
```

How each piece matches what the player does:

- **`probe`** uses `MediaExtractorCompat`, Media3's drop-in for the platform
  `MediaExtractor` built on the same container parsers ExoPlayer uses. A file the probe
  can't open is a file the player can't open.
- **`checkSupport`** uses Media3's own `MediaCodecUtil.getDecoderInfos(...)` and
  `MediaCodecInfo.isFormatSupported(format)` for audio and video, including its Dolby
  Vision → HEVC fallback. For subtitles it uses `DefaultSubtitleParserFactory.supportsFormat`
  (plus the CEA-608/708 in-band path). These are the checks behind the `isSupported` flag
  that `expo-video` reports on video tracks, so the verdicts should agree with
  `unsupportedVideoTrack()` in `src/scripts/VideoPlayback.ts`. M0 confirms this on a test
  set.
- **`decodeTest`** feeds real samples to the selected `MediaCodec` decoders: about 2 s of
  the default audio track, and about 1 s of video into an `ImageReader` surface, timed.
  This catches decoders that claim support and then fail (common on cheap boxes), and
  gives a rough decode speed against the content frame rate.
- **`deviceProfile`** hashes `Build.FINGERPRINT`, the decoder list
  (`MediaCodecList.REGULAR_CODECS` names and types) and the display's HDR capabilities.
  An OS update, a different device after import, or a TV box moved to a different TV
  changes it.

### 3.2 What each part needs

| Stage | Compatibility only | Normalisation only | Both |
|---|---|---|---|
| Probe | ✅ | ✅ (track choice, duration) | ✅ once |
| Check | ✅ | — | ✅ |
| Decode test | Audio ~2 s + video ~1 s | — | Video ~1 s only; the loudness measurement already decodes the audio |
| Loudness measurement | — | ✅ | ✅ |

### 3.3 Ordering

1. **Probe + check across everything new or changed first.** Headers are cheap
   (estimated 0.2–2 s per file on local storage and MicroSD, more over a network share;
   M0 measures it). The issues list fills in within minutes of a scan.
2. **Then the decode stage**, ordered by likely-to-be-played-next: resume progress,
   recently opened, recently added.

Probing starts automatically after a scan finishes, for new and changed files only, as
issue 270 asks ("check at scan time"). It runs as a background phase after the scan
rather than slowing the scan itself.

### 3.4 The service

`src/scripts/LibraryAnalysisService.ts`, singleton (`getInstance()`), talking to the store
only through `librarySink`, like `FileScanner` and `MetadataService`:

- a persistent queue of keys needing a probe, check, decode test or measurement;
- one item at a time, paused while a scan or thumbnail generation runs, and (on low-end
  devices) while a video is playing;
- cooperative cancellation, like `FileScanner.cancelScan()`;
- a per-session budget by default, with an opt-in "analyse everything now";
- all progress and failures through `logger`, so they show in Debug Logs;
- progress in `scanReducer`'s `ScanProgress` as an `'analysing'` phase with done/total,
  reusing the existing progress UI;
- a **time estimate** for the user (below);
- the **screen kept awake** during a foreground run (below).

**Time estimate.** The user sees how long analysis will take, before starting and while it
runs:

- The setup sheet (§3.5) shows an estimate per part and in total, e.g. "Normalise audio
  levels: about 1 h 20 min for 480 files". Before anything has been measured on this device
  it comes from the file count and duration per kind (and the per-stage costs from §6.3);
  after the first few items it uses this device's own measured speed.
- While running, the progress UI shows the time remaining next to done/total.
- The service keeps a running average of wall time per item for each stage (probe, check,
  decode test, sampled loudness, full loudness), stored per `deviceProfile` so the next
  session's first estimate is already local. Remaining time = items left in each stage ×
  that stage's average; loudness stages scale it by content duration, since a 10 h
  audiobook in full mode costs far more than an episode. Estimates are rounded ("about
  20 min"); an hour-plus estimate is worth showing next to the "only while charging" option
  (§12).

**Screen awake.** M0 found that locking the screen in the middle of a measurement lost the
`MediaCodec` decoder (the system reclaims codecs from background apps) and failed that
item. So:

- While a foreground run is in progress ("Analyse library now", or analysis with its
  progress on screen), keep the screen on (`FLAG_KEEP_SCREEN_ON`, as the M0 lab does with
  `setKeepScreenOn`, or `expo-keep-awake`), and release it when the run ends, pauses or the
  screen is left.
- Treat a reclaimed decoder (`CodecException.ERROR_RECLAIMED`) as "retry this item later",
  never as a file failure or a compatibility issue.
- Analysis that keeps going with the screen off needs an Android foreground service with a
  notification. That is a follow-up (M8), not part of M3. *Built in M8: see there.*

### 3.5 Settings and setup

A **Library analysis** category in Settings with two switches:

- **Check playback compatibility**
- **Normalise audio levels**

There is no separate master switch: analysis runs while at least one part is on.

- **Setup sheet.** Opened from the category page ("Set up library analysis"). It shows
  both parts as checkboxes with a one-line cost each, including the time estimate for this
  library on this device (§3.4). **Start** stays disabled until at
  least one is ticked.
- **Turning the last part off** asks "Stop library analysis?" and pauses the queue.
  Stored results are kept, and they come back if a part is turned on again.

```ts
// settingsReducer.ts
libraryAnalysis: { compatibility: boolean; normalisation: boolean } // default both false
// selectLibraryAnalysis, selectLibraryAnalysisEnabled (= either true)
```

Plus the normalisation-only settings in §7–§8 and buttons: **Analyse library now**,
**Re-check everything**, **Clear analysis data**.

---

## 4. Own meter vs ffmpeg

### 4.1 The candidates

All three live in the same Kotlin module.

- **A — `MediaCodec` + own Kotlin meter.** A hand-written BS.1770-4 meter: K-weighting,
  400 ms blocks with 75 % overlap, channel weights, −70 LUFS / −10 LU gating, LRA.
  Roughly 200 lines, and correctness is ours to prove.
- **B — `MediaCodec` + [`libebur128`](https://github.com/jiixyj/libebur128).** The same
  decode loop, feeding PCM to a plain-C, MIT-licensed EBU R128 implementation
  (integrated, short-term, LRA, sample and true peak). Built with CMake through the
  module's `externalNativeBuild`, with a thin JNI shim.
- **C — FFmpeg via an FFmpegKit build.** `-af ebur128=peak=true` decodes and measures in
  one command with FFmpeg's software decoders. FFmpeg is the reference everyone else
  validates against.

### 4.2 Comparison

| | A: MediaCodec + own meter | B: MediaCodec + libebur128 | C: FFmpeg (FFmpegKit) |
|---|---|---|---|
| **Meter correctness** | Ours; must validate against ffmpeg (±0.3 LU full, ±1 LU sampled) | Established implementation; spot-check only | Reference |
| **Codec coverage** | The device's decoders | Same as A | Everything, including AC-3, DTS and TrueHD on phones |
| **Matches where gain applies?** | **Yes.** The in-app players use the same decoders | **Yes** | Measures files that will only ever play externally, where no gain applies |
| **Helps the compatibility check?** | **Yes**: the same extractor and decoders the check needs; measuring loudness proves the audio decodes | **Yes**, as A | **No.** FFmpeg decoding a file says nothing about whether this device's decoders can. The check still needs the `MediaCodec` path, so C means *both* stacks |
| **M1 effort (estimate)** | 3–5 days incl. validation | 2–4 days: CMake, JNI, decode loop | 1–2 days for the meter, on top of the `MediaCodec` probe the check needs anyway |
| **APK size** | ~0 | Small, tens of KB per ABI (estimate) | ~10–15 MB of `.so` per ABI, minimal package. `build-apk.yml` builds a universal APK, which carries every ABI |
| **ABIs** | All | All | The maintained fork ([`dev.ffmpegkit-maintained:ffmpeg`](https://central.sonatype.com/artifact/dev.ffmpegkit-maintained/ffmpeg)) reportedly ships **arm64-v8a and x86_64 only, minSdk 24**. Many cheap TV boxes and Fire TV devices run a 32-bit userland. Verify |
| **Supply chain** | None | One small C library, vendored at a pinned commit | Upstream FFmpegKit was retired in April 2025 and its binaries pulled. Options: community republishes ([`com.moizhassan.ffmpeg:ffmpeg-kit-16kb`](https://central.sonatype.com/artifact/com.moizhassan.ffmpeg/ffmpeg-kit-16kb), [`io.github.jamaismagic.ffmpeg:ffmpeg-kit-lts-*-16kb`](https://central.sonatype.com/artifact/io.github.jamaismagic.ffmpeg/ffmpeg-kit-lts-full-16kb), the maintained fork) or building the source-only [FFmpegKitNext](https://github.com/arthenica/ffmpeg-kit-next) in CI. Pin, vendor, check 16 KB alignment |
| **Licence** | None | MIT: attribution | LGPL-3.0: dynamic linking, attribution, offer of source. No `-gpl` variants |
| **Reading `content://`** | `ContentResolver.openFileDescriptor` → extractor | Same | FFmpegKit's `saf:` protocol, a FFmpegKit patch rather than upstream. Confirm the fork kept it |
| **Speed on weak hardware** | Device decoders, some JNI overhead per buffer | Same | Software decode. Unknown which wins. **M0 measures it** |
| **Unlocks later** | Nothing beyond measurement | Same; true peak ready if boost (M8) needs a clip guard | Measuring files that only play externally. In theory the Media3 FFmpeg audio decoder could close the in-app codec gap (AC-3/DTS on phones), but `expo-video` doesn't let us plug in a renderer, so not without forking it |

### 4.3 Recommendation

**B.** The compatibility check settles most of the question:

- Only the device's own decoders can answer "will this play in-app here". So the
  `MediaExtractorCompat` + `MediaCodec` path gets built for the check regardless.
- Given that path, B adds a reference-grade meter for tens of KB. C adds a second decode
  stack of 10–15 MB per ABI, probably without 32-bit support, to measure files the
  in-app player can't play and so can't adjust.
- A is the fallback if a CMake build inside the Expo module proves awkward.

FFmpeg stays in the **M0 bake-off** for measurement. Choose C for the meter only if M0
shows `MediaCodec` audio decode is too slow on the weakest target device (under ~8×
realtime) and FFmpeg is clearly faster, or if the project decides to normalise external
playback after all (§8.4). Even then, the compatibility check stays on `MediaCodec`.

---

## 5. Playback compatibility check (issue 270)

### 5.1 Facts, verdicts, issues

Three layers, so the expensive part (reading files) is done once and the
device-dependent part can be redone cheaply:

- **Facts** (`IMediaProbe`, from `probe`): container, duration, tracks with MIME type,
  codec string, profile, language, default flag, resolution, frame rate, colour
  transfer (SDR/PQ/HLG), channels, sample rate. Also the sidecar subtitle files found
  next to the video at scan time. Device-independent and portable.
- **Verdicts** (`IPlaybackCheck`, from `checkSupport` + `decodeTest`): per-track support
  on *this* device, tagged with the `deviceProfile` they were made under.
- **Issues**: computed in TypeScript from facts + verdicts + settings (preferred audio
  language). Pure and unit-tested; never stored.

When `deviceProfile()` changes, verdicts are marked stale. `checkSupport` reruns from the
stored facts without touching the files (seconds for the whole library), and decode
tests are re-queued.

### 5.2 Ranking

The issue's ranking, made concrete. An item's status is its worst issue. An audiobook's
status is the worst of its parts.

| Severity | Code | Meaning | Detected by |
|---|---|---|---|
| **Error** | `unreadable` | The file can't be opened (permission lost, file gone, storage unplugged) | probe |
| **Error** | `unsupported-container` | No Media3 extractor recognises it, or it has no tracks | probe |
| **Error** | `no-video-decoder` | A video file whose video tracks this device can't decode. Today this shows as sound over a black screen | check |
| **Error** | `no-audio-decoder` | Audio tracks exist but none decodes: the **silent video**. Today the player can't detect this (`expo-video`'s `AudioTrack` has no support flag, ARCHITECTURE.md §13) | check + decode test |
| **Error** | `decode-failed` | The decoder claimed support but failed on real samples | decode test |
| **Warning** | `preferred-audio-unsupported` | Another audio track plays, but not the one in the user's remembered language (`videoAudioLanguage`) or the file's default | check |
| **Warning** | `subtitles-unsupported` | The file has subtitle tracks, but none in a format the in-app player can show | check |
| **Warning** | `sidecar-subtitles-ignored` | Subtitle files (`.srt`, `.ass`, …) sit next to the video, but the in-app player only shows embedded tracks | probe (scan listing) |
| **Warning** | `may-stutter` | Decode test ran slower than ~1.2× the content frame rate, or the resolution/frame rate exceeds the decoder's advertised limits | check + decode test |
| **Warning** | `hdr-unsupported` | HDR10/HLG/Dolby Vision content and this device/display can't present it, so colours will look washed out or wrong | check (display caps) |
| **Info** | `subtitles-basic-styling` | The only subtitles are styled SSA/ASS. Media3 renders them with basic styling only (VLC uses libass), so fansub styling and positioning are lost | probe |
| **Info** | `no-subtitles` | No subtitles of any kind. Most files are like this, so it is not a warning by default (open question 1) | probe |

Audiobook parts only use `unreadable`, `unsupported-container`, `no-audio-decoder` and
`decode-failed`.

### 5.3 Where results show up

- **Badges** on tiles and rows: red for errors, amber for warnings. They respect the
  existing view types; no badge for info.
- **Playback issues** list on the Library analysis settings page, grouped by severity
  then section, each row opening the item. Counts in the category summary line. A
  per-codec breakdown (e.g. "212 files use AC-3, 31 use DTS") comes free from the stored
  facts. It answers the earlier plan's open question about what share of a real library
  needs codecs the in-app player can't decode.
- **Item details / edit mode**: the issue list with a plain-language line each, e.g.
  "No audio: this device can't decode DTS. Try the external player."
- **Play-time fast path**: for a known **error**, `videoplayer.tsx` and `player.tsx` skip
  the load attempt (and the `LOAD_TIMEOUT_MS` wait) and go straight to the existing
  problem overlay with **Open in external player**. For `no-audio-decoder` that replaces
  a silent video nobody can explain.

### 5.4 Limits

- Capability answers are only as honest as the device's codec list. The decode test
  exists because cheap boxes lie, but a 1 s test can't catch a decoder that fails 40
  minutes in.
- `may-stutter` is a heuristic from a short sample, so it is a warning, never an error.
- The check covers the in-app players only. A file flagged as an error may well play in
  VLC, which is exactly what the fast path offers.

---

## 6. Audio normalisation — measuring

### 6.1 Why it is a background pass

The Expo players don't expose decoded audio. `expo-video` builds ExoPlayer with a stock
`DefaultRenderersFactory` and exposes no audio processor or session ID. `expo-audio`'s
sampling is built on `android.media.audiofx.Visualizer`, which needs `RECORD_AUDIO` (the
app blocks unused permissions for the Amazon Appstore) and returns a low-rate 8-bit
waveform taken after the volume stage. So the analysis pass measures, not playback.

### 6.2 The measurement surface

```ts
export interface LoudnessResult {
  integratedLufs: number;      // gated, ITU-R BS.1770-4
  peakDbfs: number;            // sample or true peak; needed only for boost (M8)
  loudnessRangeLu: number;     // informational
  analysedSeconds: number;
  durationSeconds: number;
  mode: 'sampled' | 'full';
  spreadLu: number;            // std-dev of per-window loudness; high ⇒ sample unreliable
}
```

Same surface whichever meter wins the bake-off.

### 6.3 Sampled and full

**Sampled (default):** `N = 12` evenly spaced windows of `W = 15 s` between 5 % and 95 %
of the track, so 3 minutes of audio regardless of length. BS.1770 gating is per-block,
so sampled blocks estimate the gated mean without bias.

**Full:** only when the item is shorter than `N × W` (then it costs no more than a sample) or
the user asks for one item. M0 dropped the automatic full pass for `spreadLu > 4 LU`: the
full-mode stages were too slow to finish on the Fire HD. A high spread is shown on the item
instead. Every item gets its exact gain, so there is no
"near the boundary" case to escalate for.

Measured track: the one the player will pick. That is the remembered `videoAudioLanguage`
track if present, else the file's default, else the first decodable one. The
compatibility facts already know which that is.

**Cost estimates** (assuming ~40× realtime audio decode on a modern phone, ~10× on a
cheap TV box; **M0 measures it**):

| Item | Sampled | Full |
|---|---|---|
| 22 min episode, phone | ~4 s | ~33 s |
| 2 h film, cheap TV box | ~18 s | ~12 min |
| 10 h audiobook, cheap TV box | ~18 s | ~60 min |

### 6.4 Groups

- **TV seasons:** a probe set of first, middle and last episode. Within 1.5 LU → every
  episode inherits the mean; otherwise measure each. 200 episodes cost ~27 analyses.
- **Audiobooks:** one gain per book (`folderKey`), like ReplayGain album gain. Measure two
  or three parts and average them; every part of a short book.
- **Films and Personal videos:** individually.

Grouping applies to loudness only. The compatibility probe looks at every file, because
one odd episode in a season is exactly what issue 270 wants found. Probing is cheap.

---

## 7. Audio normalisation — targets and gains

Pure TypeScript in `src/scripts/LoudnessPlanner.ts`.

### 7.1 Two targets

Films, TV and Personal videos share **one video target `T_v`**, because a film followed
by an episode is exactly the switch that shouldn't need the remote. Audiobooks get their
own **`T_a`**.

### 7.2 Choosing a target when gain can only go down

Both players clamp `volume` to 0…1. Too high a target leaves many items quieter than the
rest. Too low a target leaves speakers short of headroom even at full device volume.

| Mode | Target | Notes |
|---|---|---|
| `auto` *(default)* | `max(P10, floorLufs)` | ~90 % of items line up exactly. Floors (guesses, tuned in M0): **−26 LUFS video, −20 LUFS audiobooks** |
| `standard` | −23 (EBU R128) or −24 (ATSC A/85) | Fixed reference |
| `custom` | User-entered LUFS | Escape hatch |

At least 8 measured items per target are needed for `auto`; below that it uses
`standard`. The target re-plans for free as measurements arrive.

### 7.3 Gain

```ts
export type LoudnessStatus = 'unmeasured' | 'adjusted' | 'below-target' | 'overridden';
export function computeGain(lufs: number, target: number, opts: { maxCutDb: number /* 20 */ }):
  { gainDb: number; status: LoudnessStatus; shortfallDb?: number };
export function gainToVolume(gainDb: number): number; // 10^(gainDb/20), clamped to 0…1
```

1. `raw = target − lufs`. If `raw ≤ 0`, the gain is `max(raw, −maxCutDb)` and the status
   is `adjusted`.
2. If `raw > 0`, the gain is 0 and the status is `below-target`, with the shortfall
   reported (until boost, M8).
3. A `gainDbOverride` wins over both.

Summary after analysis:

> *Video: 612 measured, target −25.1 LUFS, 548 levelled, **64 still quieter** (up to
> 4.2 dB). Audiobooks: 38 books, target −19.0 LUFS, all levelled.*

---

## 8. Audio normalisation — applying

### 8.1 Where

`src/scripts/playbackGain.ts`:
`playbackVolumeFor(key, state): number`, which returns 1 when normalisation is off or the
item is unmeasured. It takes state as a parameter, so `AudiobookPlayer` passes
`librarySink.getState()` (it must not import `@/store/store`).

- **Audiobooks:** `AudiobookPlayer.play()`. The singleton reuses one `expo-audio` player,
  so set `volume` on every book load. Key `audiobook:<folderKey>`.
- **Video:** the `useVideoPlayer` setup callback in `src/app/videoplayer.tsx`. Key
  `movie:`, `episode:` or `personal:<parsedPath>`. Play-next remounts via
  `router.replace`, so the next episode gets its own volume.

Neither player screen has a volume control, so the gain owns `player.volume`. Checked in
the SDK 55 sources: `expo-audio`'s duck and regain restore the value we set
(`Playable.setVolume` updates `previousVolume`), and `expo-video` restores `userVolume`
after unmuting. M0 confirms this on a device.

### 8.2 One-time adjustment

Most of the library gets quieter when normalisation is turned on. The setting's
description says "you may want to raise your device volume once". Turning it off returns
to unity.

### 8.3 Override

`gainDbOverride?: number` on `IMediaOverride`: additive, ≤ 0 dB while attenuation-only,
slider in `src/app/edititem.tsx` next to the measured LUFS.

### 8.4 External playback and passthrough

- **External playback:** not normalised. The system-volume preset needed a native volume
  module, `MODIFY_AUDIO_SETTINGS` and restore logic. It is parked as an M8 idea, and it is
  the case where FFmpeg's codec coverage would start to matter.
- **HDMI passthrough:** an AC-3/E-AC-3 bitstream sent to a receiver ignores `volume`. M0
  checks whether `expo-video`'s default sink passes through. If it does, the
  compatibility facts already know the audio codec, so detect it (HDMI output with
  encoded-surround support plus such a track) and say "normalisation can't apply on this
  output".

---

## 9. Data model and persistence

All in `libraryReducer`, persisted as new rows in `LibraryStore`'s `kv` table. Add them to
`KV_KEYS` and `KV_KEYS_ADDED_LATER`; no `LIBRARY_STORE_VERSION` bump, the same way
`watchProgress` was added.

```ts
/** Device-independent facts about one file. Keyed by file parsedPath (`probes` row). */
export interface IMediaProbe {
  fingerprint: string;              // `${size}:${lastModified}` or `${size}`
  probedAt: number;
  error?: 'unreadable' | 'unsupported-container';
  container?: string;
  durationSeconds?: number;
  tracks: IProbeTrack[];
  sidecarSubtitles: string[];       // filenames found next to the file at scan time
}
export interface IProbeTrack {
  index: number;
  kind: 'video' | 'audio' | 'subtitle';
  mimeType: string;
  codecs?: string;
  language?: string;
  isDefault: boolean;
  width?: number; height?: number; frameRate?: number; colorTransfer?: 'sdr' | 'pq' | 'hlg';
  channels?: number; sampleRate?: number;
}

/** Per-device verdicts for one file. Keyed by file parsedPath (`playbackChecks` row). */
export interface IPlaybackCheck {
  deviceProfile: string;
  checkedAt: number;
  supported: Record<number, boolean>;   // track index → decodable here
  decodeTest?: { audioOk?: boolean; videoOk?: boolean; videoSpeed?: number };
}

/** Loudness per playable item. Keyed by the namespaced override key (`loudness` row). */
export interface ILoudnessEntry {
  lufs: number; peakDbfs: number; spreadLu: number;
  mode: 'sampled' | 'full' | 'group-inherited';
  track: number;
  fingerprint: string;
  measuredAt: number;
  groupKey?: string;
}
```

- **Keys:** probes and checks are per *file* (`parsedPath`, like `watchProgress`), since
  an audiobook has many parts. Loudness is per *item* (`movie:`, `episode:`, `personal:`,
  `audiobook:<folderKey>`). A selector rolls per-file issues up to items.
- **Reducers and selectors:** `setProbes`, `setPlaybackChecks`, `setLoudnessEntries`
  (batched), `clearLibraryAnalysis`, plus `selectProbe`, `selectPlaybackIssues(key)`,
  `selectLoudnessForKey`, following the `select*` pattern.
- **Rescan carry-over** in `FileScanner.scanAllSources`, next to the poster and metadata
  carry-over: keep probes and loudness whose fingerprint matches. Sidecar subtitle
  detection comes from the scan's directory listing, which already has every sibling
  file.
- **Export/import** (`ImportExportService`): include probes and loudness (portable). Leave
  out playback checks, since they belong to the device that made them. On another device
  they are recomputed from the imported facts.
- **`smb.json` sidecar** (optional, later): additive `loudness?: { lufs, peakDbfs, mode }`
  on `SmbJsonMovieData` / the episode entries in `SmbJsonShowData` (`src/scripts/SmbTypes.ts`),
  so measurements travel with the files. Purely additive, so `smbVersion` stays `1` and
  older readers ignore it. Written in `ImportExportService.exportToFilesystem`, read in
  `FileScanner`'s `smb.json` parse. Not needed for v1; export/import covers reinstalls.

---

## 10. Milestones

Ordered so the compatibility check ships first. It is smaller, immediately useful, and
builds the extractor + decoder path that normalisation then reuses.

### M0 — Feasibility spike and bake-off *(2–3 days, gating)*

On the slowest target device (ideally a 32-bit Fire TV or cheap box) and a mid-range
phone, with a set of MKV/AC-3, MKV/DTS, MKV/HEVC 10-bit, MP4/AAC, a Dolby Vision file,
WebM/Opus, MP3 and M4B files, including some known to fail in-app:

1. **Compatibility:** do the `probe` + `checkSupport` verdicts match what `expo-video`
   actually does (`isSupported`, black screen, silent video)? Does a 2 s audio decode
   catch the silent-video case? How long does probing take over SAF on internal storage,
   MicroSD and a network share?
2. **Measurement bake-off:** B (`libebur128`) vs C (FFmpegKit `ebur128`): realtime factor,
   SAF access, decode success, LUFS agreement, ABIs actually present in the FFmpeg AAR.
3. **Players:** `player.volume` survives duck and regain, a call, lock-screen controls,
   play-next.
4. **Passthrough** (TV box + receiver, if available): does `volume` do anything on AC-3?
5. **Floors:** −26 / −20 LUFS loud enough on a phone speaker at full volume?

**Exit:** measurement path chosen and written into §4; compatibility verdicts match the
player on the test set.

### M1 — Native module: probe, support, decode test

`modules/zibo-media-analysis/`: `probe`, `checkSupport`, `decodeTest`, `deviceProfile`,
`cancel`. Uses `MediaExtractorCompat`, Media3 `MediaCodecUtil`/`MediaCodecInfo`,
`DefaultSubtitleParserFactory`.

**Exit:** the M0 test set gives the expected verdicts from JS.

*Status (2026-12-11):* the M0 spike module already had all five functions, so M1 hardened it
rather than starting over. `checkSupport(tracks)` now works from the stored facts alone (the lab's
`checkSupportLive(uri, tracks)` keeps the fresh-extraction comparison). An `exceeds-capabilities`
verdict counts as playable for audio only (`isTrackPlayable`), which fixes the one M0 mismatch, a
DVB MKV whose MP2 track plays. The decode test runs on the tracks the player will try
(`selectedTrack`), and a codec reclaimed by the system mid-test is reported as `reclaimed`, not as
a failure (§3.4). The exit check needs a lab re-run on the Fire HD.

### M2 — Data model and persistence

`IMediaProbe`, `IPlaybackCheck` (and the `ILoudnessEntry` type, unused until M5),
`LibraryStore` rows, rescan carry-over, sidecar subtitle listing in the scanner,
export/import of the portable parts.

**Exit:** Jest: survives restart, rescan and export/import; checks are dropped on a
`deviceProfile` mismatch.

*Status (2026-12-11):* done. Differences from §9, all deliberate:

- The types and pure helpers live in `src/scripts/libraryAnalysis.ts`, not in
  `libraryReducer.ts`, so the service and tests can use them without the store.
- `IPlaybackCheck.support` stores Media3's `FormatSupport` per track rather than a boolean, because
  M1 showed the playable rule depends on the track kind (`isTrackPlayable`).
- Sidecar subtitles are stored on the scanned object (`IMediaObject.sidecarSubtitles`), since they
  come from the scan's directory listing and are rebuilt by every scan. A subtitle file counts when
  it is named after the video (`Film.en.srt`), or when the video is the only one in its folder.
- The fingerprint comes from the native side: `probe` now returns `sizeBytes` / `lastModifiedMs`,
  and a new `fileStat(uri)` returns just those (one provider query) so M3 can tell a changed file
  without re-probing it. A scan cannot fingerprint files itself (a SAF listing has no sizes), so
  "rescan carry-over" keeps every entry whose file or item is still in the library (including
  unavailable ones) and drops the rest; a changed file is caught by its fingerprint when the service
  next looks at it.
- Export/import is a "Library analysis" switch in the JSON backup; imports merge, newer entry wins.

### M3 — Analysis service and settings

`LibraryAnalysisService` (§3.4) with probe → check → decode-test stages,
post-scan trigger, `'analysing'` progress, device-change recheck. Settings category,
the two switches, setup sheet with **Start** disabled until a part is ticked (§3.5).
Time estimate in the setup sheet and the progress UI, from per-stage averages stored per
device; screen kept awake during a foreground run; reclaimed decoders retried later
(§3.4).

**Exit:** turn on compatibility, rescan, and the queue works through the library in the
background without stalling the UI. The setup sheet shows an estimate before **Start**, the
progress UI shows time remaining, and the screen does not lock during "Analyse library
now". Jest covers the estimate arithmetic (pure TS).

*Status (2026-12-11):* built; the exit check needs the Fire HD. Differences from §3.4–§3.5:

- **No persisted queue.** Every run re-plans from what is stored (`planAnalysisWork`): a file
  without a probe needs probing, one without a verdict from this device needs a check, a video (or
  the first part of an audiobook) without a decode test needs one. A stopped run just continues
  next time. Order is §3.3: in progress, then recently opened, then recently added.
- **Progress is not a `ScanProgress` phase.** It lives in `scanReducer.analysisProgress`, because an
  `'analysing'` phase would mark the library as busy and block rescans for something that runs
  in the background. It shows on the Library analysis settings page (stage, done/total, time left,
  **Stop**); a banner on the library screens can follow with M4.
- **Pauses:** a scan pauses it (it restarts 3 s after the scan ends), and so does the in-app video
  player on every device, not only low-end ones, since a decode test competes for the same
  hardware decoder. A background run decode-tests at most 25 files; "Analyse library now" has no
  budget and keeps the screen on while the settings page is open.
- **Estimate:** probe 1 s, check 50 ms and decode test 4 s per file until this device has measured
  its own (cumulative average, then a moving average over 50). Loudness stages, and scaling by
  duration, join in M5.
- **Changed files** are not yet caught by fingerprint: a stored probe is trusted until the file
  leaves the library. M5 adds a `fileStat` check before measuring, where a stale probe matters
  more. A probe that could not open the file (`unreadable`) is retried every run.
- The **Normalise audio levels** switch is shown but disabled until M5.

### M4 — Compatibility issues and UI *(the issue 270 deliverable)*

- `src/scripts/playbackIssues.ts` (pure): facts + verdicts + settings → ranked issues.
  Jest covers every code in §5.2, rollup for audiobooks, and stale-profile handling.
- Badges, Playback issues list, item details lines, play-time fast path in
  `videoplayer.tsx` and `player.tsx`.

**Exit:** on a device, a known silent-DTS file and a file with unsupported subtitles show
an error and a warning before playing, and pressing play on the DTS file goes straight
to the external-player offer.

*Status (2026-12-11):* built; the exit check needs the Fire HD. Notes and differences from §5:

- `playbackIssues.ts` covers every §5.2 code. Verdicts from another device profile count as "not
  checked", so only probe-based issues show until the service re-checks. The device's profile
  hash and display HDR types are recorded in settings (`libraryAnalysisDevice`) by the service, so
  issues can be computed without a native call.
- `may-stutter` comes from the decode test only (below 1.2× realtime). A video track rated
  `exceeds-capabilities` (resolution or frame rate past the decoder's limits) is already
  `no-video-decoder`, since M0 showed those tracks don't play.
- `hdr-unsupported`: a PQ or Dolby Vision track needs HDR10, HDR10+ or Dolby Vision on the
  display, an HLG track needs HLG. Not raised until the display is known.
- `preferred-audio-unsupported`: the remembered language's track (same matching as the player),
  else the file's default, is unplayable while another track plays.
- Badges show on files and on folders (worst of the files below), only while the compatibility
  part is on, and not on posters in edit mode (the pencil uses that corner).
- The Playback issues list expands a row to its lines and an "Open in another app" button rather
  than navigating to the item, since browse screens have no deep link to one item yet. The codec
  breakdown sits under it.
- Item details are on the edit screen ("Playback on this device").
- The fast path skips `unreadable` (storage may be back). "Try anyway" (video) or pressing play
  again (audiobook) loads the file normally.

### M5 — Loudness measurement

Add `measureLoudness` (option B: vendored `libebur128`, CMake, JNI; or C if M0 says so).
Sampled/full modes, group probing. Validate against desktop `ffmpeg -af ebur128` on a
reference set that includes the EBU R128 test tones (±0.3 LU full, ±1 LU sampled). The service gains the measurement stage, and when both parts are on
it skips the separate audio decode test.

*Status (2026-12-12):* service side built; the exit check (desktop reference, EBU tones) is the
lab's job on the Fire HD and is still open. Notes:

- Meter B (`measureLoudness`, already in the module since M0) is the production meter. Sampled
  only, per Kallum's M0 decision: 12 × 15 s windows over 5–95 % (`sampleWindows`, moved from the
  lab to `src/scripts/loudnessPlan.ts`); a track shorter than the sample is measured whole. No true
  peak (only boost, M8, needs it).
- `loudnessPlan.ts` (pure) plans the work: films and Personal videos individually; seasons of
  four or more episodes by a probe set (first, middle, last), inheriting the mean within 1.5 LU,
  else episode by episode; audiobooks as the mean of first, middle and last part. Entries are
  current while the measured file's fingerprint and the player's track still match, so a new
  remembered audio language re-measures the affected films.
- Stage order is probe → check → decode → loudness (Kallum's review). The plan suggested skipping
  the audio decode test for measured files instead, but a decode test costs seconds and a
  measurement ~25 s, so testing first and not measuring files with a known playback error
  (`knownPlaybackError`: no picture, no sound, failed test play, unsupported file) saves more;
  those files go to another app, where in-app gain can't apply. Check runs whenever either part is
  on (the track choice needs verdicts); decode only with compatibility on.
- Before measuring, `fileStat` compares the fingerprint (the M2 → M5 deferral): a changed file is
  re-probed instead and measured on a later run.
- Background runs make at most 10 measurements (about 25 s each on the Fire HD); "Analyse library
  now" does the rest. A failed or silent measurement isn't retried until the app restarts.
- The estimate gains a `loudness` stage (25 s per measurement until measured) and the setup sheet
  shows each part's time and the total. The **Normalise audio levels** switch is now on offer; it
  only measures until M6/M7 apply gain. The edit screen shows the measured value, and notes a
  spread above 4 LU.

### M6 — Planner *(pure TS)*

`LoudnessPlanner.ts`: `percentileTarget`, `resolveTarget`, `computeGain`, `gainToVolume`,
`groupCohesion`, `selectProbeSet`, `planLibrary`. Jest: empty, single, identical, bimodal,
floor clamp, `maxCutDb`, below-target, overrides, minimum-sample fallback, cohesive vs
mixed seasons.

*Status (2026-12-12):* built (pure TS, all Jest cases above). Notes:

- `percentileTarget` interpolates between ranks (P0 = quietest, P100 = loudest). Every item counts
  once towards its target: a film, a Personal video, an episode (measured or inheriting its
  season's value) or a book. So a long uniform series weighs as many items as it has episodes,
  which matches "~90 % of items line up".
- `resolveTarget` reports how the target was chosen (`auto`, or `standard` while fewer than 8
  items are measured or `custom` has no value) and whether `auto` sat on the floor.
- `computeGain` also covers an item with an override but no measurement (`overridden`) and one
  with neither (`unmeasured`, 0 dB). An overridden item's measurement still counts towards the
  target. `planLibrary` returns the gains, the two targets and per-target counts for the summary
  line (M7 writes the sentence).
- `selectProbeSet` and `groupCohesion` moved here from M5's `loudnessPlan.ts`, which now uses
  them, so the planner and the measuring plan share one definition.
- `IMediaOverride.gainDbOverride` exists (type only); its slider comes with M7. The target
  settings (§7.2) also come with M7, so `store/loudnessSelectors.ts` plans with the defaults
  (`auto` for both).
- The edit screen's Loudness lines add the planned change ("Planned volume: 4.2 dB quieter, to
  the target of −24.1 LUFS", or the shortfall for a quieter item). Nothing is applied yet.

### M7 — Applying gain *(the normalisation deliverable)*

`playbackGain.ts` (+ tests), `AudiobookPlayer.play()` and `videoplayer.tsx` set
`volume`, `gainDbOverride` + slider, normalisation settings (§7.2) and summary line,
gain logged per item. A **volume override in the player** (asked for after the M0 Fire HD
listening test): a control on the video and audiobook player that sets `volume` back to 1.0
for what is playing now, for a noisy room or a car, without turning normalisation off. It
lasts for that playback only and does not touch `gainDbOverride`.

**Exit:** a loud and a quiet film back to back need no volume change; same for two
audiobooks; the level holds through an interruption.

*Status (2026-12-12):* built; the exit check needs the Fire HD. Notes:

- `playbackGain.ts`: `playbackGainFor(itemKey, state)` returns `{ volume, gainDb, status }`
  (`status: 'off'` while normalisation is off), `playbackVolumeFor` just the volume.
  `store/loudnessSelectors.ts` now takes `Pick<RootState, 'libraryReducer' | 'settingsReducer'>`
  so `AudiobookPlayer` can pass `librarySink.getState()`.
- Audiobooks: the gain is worked out on every part load (cheap, and picks up a new measurement or
  setting at the next part), applied after `replace` and again once the part has loaded. Key
  `audiobook:<folderKey>`.
- Video: `VideoRequest` gained `itemKey` (`movie:`, `episode:` or `personal:` + parsedPath). The
  gain is read once when the screen opens, like the other player settings; play-next remounts the
  screen, so the next episode gets its own.
- Logged per item: "Volume for … : −6.2 dB (adjusted), volume 0.49" (or "normalisation off, full
  volume").
- **Full volume** (the per-playback override): a corner button on the video player and a pill on
  the audiobook player, shown only when the item is actually turned down. It sets `volume` to 1
  for this video, or for this book until another book is loaded (moving between parts keeps it).
  Nothing is stored and `gainDbOverride` is untouched. The button is off by default (Kallum's
  call): the **Full volume button** switch under Audio levels (`settings.fullVolumeButtonEnabled`,
  in the JSON settings backup) turns it on for both players.
- Settings → Library analysis → **Audio levels** (shown while normalisation is on): the summary
  line per target (`describeGainPlan` in `LoudnessPlanner.ts`), then a level per target:
  Automatic, Broadcast (−23 LUFS, EBU R128), US broadcast (−24 LUFS, ATSC A/85) or Custom (slider,
  −31 to −14 LUFS). Stored as `settings.loudnessTargets`; the custom value is kept when switching
  away from Custom.
- Edit screen: a "Volume for this item" slider (as it is … 20 dB quieter, 0.5 dB steps) stores
  `gainDbOverride` when released, and "Use the planned volume" clears it. It applies at once,
  not on Save. Shows have no slider (the override is per item).
- The normalisation switch's description now says items play at the same volume and that most get
  quieter, so the device volume may need raising once (§8.2).
- Not done: the target settings are not in the JSON settings backup (the analysis switches aren't
  either).

### M8 — Optional follow-ups

- **Boost for quiet items**, if the below-target list matters: `LoudnessEnhancer` on the
  player's audio session (needs a patch or fork of the Expo players, which don't expose
  it), or a system-volume step plus `player.volume` trim while our player is active.
  Brings back `library-median` and a clip guard.
- **Normalise external playback** with the system-volume preset, if asked for.
- **Sidecar subtitles in the in-app player**, which would remove the
  `sidecar-subtitles-ignored` warning class rather than just reporting it.
- **Per-item "always use external player"** override, set from an error's details.
- **Analysis with the screen off**: an Android foreground service (with its notification
  and a partial wake lock) so a long first pass can run overnight while charging, instead
  of keeping the screen on (§3.4). *Built first (2026-12-12), see below.*

**Screen off — status (2026-12-12):** built; needs the Fire HD check.

- `AnalysisForegroundService` (Kotlin, in the module): started by `startBackgroundWork` once a run
  has work (a run with nothing to do shows nothing). Low-importance notification "Analysing your
  library" with the stage, done/total, time left and a progress bar, updated at most every 2 s
  and on each stage change; **Stop** stops the run (stored results kept, as with the Stop button
  in Settings); tapping it opens the app. Holds a partial wake lock (12 h safety timeout). Type
  `dataSync` (API 29–34) or `mediaProcessing` (API 35+, which also gets `onTimeout` after the
  system's 6 h a day: the run stops).
- A headless JS task is held with the service. Without it React Native pauses JS timers while the
  activity is paused, and the library autosave (SQLite) runs on a timer, so results found with the
  screen off would only be saved once the screen came back on.
- Setting **Keep going with the screen off** (Settings → Library analysis, on by default,
  `settings.libraryAnalysisScreenOff`, not in the JSON backup like the other analysis switches).
  On: background and "Analyse library now" runs both hold the device, and the screen is not kept
  on. Off, or when the system refuses to start the service: "Analyse library now" keeps the screen
  on as before. Android 13+ asks for the notification permission when it is switched on or a run
  is started; a refusal only hides the notification.
- Background runs keep their budgets (25 decode tests, 10 measurements); "Analyse library now"
  is the overnight run. A reclaimed decoder still ends the run with a retry 5 min later; that
  timer only fires once the screen is back on, since the hold ends with the run.
- Not done: "only while charging" (§12, item 6).

---

## 11. Dropped from the first version, and why

| Dropped | Why |
|---|---|
| System-volume preset before handoff, its native module and reference-volume tracking | In-app players apply exact gain. Parked as an M8 idea for external playback |
| ReplayGain / R128 tagging, `global_gain` patching, `loudnorm` re-encoding (old M6/M7) and their write-verify-swap machinery | All baked gain into files because playback couldn't be controlled |
| Media3 Transformer evaluation | Was for file rewriting |
| Deadband as the "touch or don't touch" rule | Applying gain is free |
| Separate film and TV targets | Contradicts "no volume change between programmes" |
| Target "stickiness" rules (force −23 LUFS for anything written into files) | Only mattered for baked-in gain; nothing is written now |

Still out of scope, as in the first version: **dynamic range compression / night mode**
(loud explosions vs quiet dialogue *within* one item). That is a different problem and a
different feature.

---

## 12. Performance and battery guard rails

1. Analysis never blocks the UI, a scan or (on low-end devices) playback. One item at a
   time.
2. Probe and check before any decoding, so the cheap, high-value results come first.
3. Sampled loudness by default; groups before members.
4. Fingerprint cache + rescan carry-over: each file version is read once. A device change
   reruns only capability queries and short decode tests, never a full measurement.
5. Session budget with a persistent queue.
6. If decode is slower than ~4× realtime on a device, the decode stage defaults to "only
   while charging".
7. The user always sees a time estimate before starting and time remaining while running
   (§3.4), so a long first pass is a choice, not a surprise.
8. Screen kept awake during a foreground run; a reclaimed decoder is retried later, not
   recorded as a failure (§3.4).

---

## 13. Testing

Automated (`npx jest --ci --watchAll=false`): `playbackIssues`, `LoudnessPlanner`,
`playbackGain`, `LibraryStore` rows, `FileScanner` carry-over and sidecar subtitle
listing, `ImportExportService` round-trip (checks excluded), and service queue ordering
with a fake native module. Follow the existing `librarySink` fake-store pattern.

Manual, on hardware (**can't be verified in CI or a sandbox**: SAF, Media3 extractors,
device decoders and playback are all involved):

- The M0 test set: verdicts vs real in-app playback, on more than one device.
- Measurement accuracy against desktop ffmpeg; sampled vs full on ~20 real items.
- Level consistency across film → episode → Personal video, and across audiobooks.
- Audio focus, calls, Bluetooth, lock screen, play-next.
- Device change: import on a second device, confirm verdicts are recomputed.
- HDMI passthrough on a TV box with a receiver.
- Battery and thermals during a full analysis run on a low-end device.

Per AGENTS.md, `npm run typegen`, `npx tsc --noEmit`, `npm run lint` and Jest must pass
for every milestone.

---

## 14. Open questions

1. **"No subtitles" in issue 270.** This plan reads it as "the file has subtitles the
   in-app player can't show" (warning), and lists files with no subtitles at all as info.
   Should files with none at all be a warning instead (e.g. for a household that relies
   on subtitles)?
2. **B or C for the meter?** Answered by the M0 bake-off (§4.3).
3. **Do `checkSupport` verdicts match `expo-video` on every device?** M0 tests two
   devices; mismatches in the field should be logged with the device profile so the check
   can be tuned.
4. **Should the setup sheet be offered at the end of first-run setup** (`firsttime.tsx`),
   or only from Settings? Compatibility is cheap enough that offering it early may be
   worth it; normalisation probably isn't.
5. **Floor values** (−26 / −20 LUFS) are guesses; tuned in M0 and real use.
6. **How many items end up below target?** Decides whether boost (M8) is worth patching
   the Expo players.
7. **Does `expo-video` pass AC-3/E-AC-3 through over HDMI by default?**
8. **Is `lastModified` reliable for SAF entries** in the fingerprint? Falls back to size.
9. **Group cohesion threshold** (1.5 LU) is a guess; check on a real multi-season library.
10. **Multi-track files.** Loudness is measured on the track the player will pick (§6.3).
    If the user switches to another language mid-play with the track picker, the gain may
    be slightly off for that track. Measuring every audio track is possible later and
    probably not worth it.
11. **Subtitle timing offset** is something external-player users rely on, and the
    in-app player doesn't offer it. Out of scope here, but the `subtitles-*` issues are a
    natural place to point users at the external player when it matters.
