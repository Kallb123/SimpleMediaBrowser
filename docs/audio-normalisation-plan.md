# Audio Normalisation — Implementation Plan

*First written 2026-08-09 against v2.0.0 · Rewritten 2026-12-06 against `main` @ `19ec83c`
(v2.6.0, Expo SDK 55, RN 0.83) now that Zibo plays video and audiobooks itself.*

This replaces the earlier plan and its companion `in-app-playback-normalisation.md`. Both
were written while Zibo only handed files to VLC/MX Player, so most of their machinery
existed to work around having no control over playback. That constraint is gone.

---

## TL;DR

**Goal:** the whole library plays at the same perceived loudness. Going from a quiet
2003 film to a loud modern episode, or from one audiobook to the next, should not mean
reaching for the volume.

| Question | Short answer |
|---|---|
| **How is the level changed?** | `player.volume` on the in-app players (`expo-video` for video, `expo-audio` for audiobooks). Exact, per item, no side effects outside the app. |
| **Catch?** | Both players clamp `volume` to 0…1, so they can **turn down but not up**. The target sits near the quiet end of the library, and you raise the device volume once. Items quieter than the target stay quiet unless the optional boost milestone (M6) is built. |
| **How is loudness measured?** | EBU R128 / ITU-R BS.1770 integrated loudness (LUFS), in a background pass. The players don't expose decoded audio, so they can't measure as they play. |
| **Our own meter or ffmpeg?** | Compared in §3. **Recommendation: decode with Android's `MediaCodec` and measure with `libebur128`** (small MIT C library, reference-grade). FFmpeg stays in the running as the competitor in the M0 bake-off: easiest to integrate and covers every codec, but a community-forked dependency, ~10–15 MB per ABI, and (for the maintained fork) no 32-bit build. |
| **Does it modify files?** | No. Tagging, mp3gain-style patching and `loudnorm` re-encoding are dropped (§8). |
| **External player?** | Not normalised. Anything that plays externally, by setting or as a fallback, plays at its own level (§5.4). |
| **Cost on a slow device?** | Sampled measurement (~12 × 15 s windows) is seconds per item. Episodes of a season are measured as a group. A large library is a one-off background job of a few hours on a cheap TV box (to be confirmed in M0). |

---

## 1. What changed, and what it simplifies

| Earlier plan (external handoff) | Now (in-app playback) |
|---|---|
| Set the system `STREAM_MUSIC` volume before firing the intent, then restore it on return | `player.volume = 10^(gainDb/20)`. Nothing outside the app is touched. |
| Reference-volume tracking, restore-on-resume, fighting the volume rocker | Gone |
| Gain quantised to device volume steps (~0.5–2 dB) | Exact |
| Only touch items outside a ±2 LU deadband, because each adjustment was clumsy | **Every measured item gets its exact gain.** Applying it is free. |
| Separate film / TV / audiobook targets | **One video target** (films, TV, Personal) and one audiobook target (§4.1) |
| File-level options (ReplayGain tags, `global_gain` patching, `loudnorm`) to bake gain in | Dropped (§8) |
| Clip guard for boosts | Not needed while gain is attenuation-only |
| The ffmpeg decision was driven by file rewriting | The decision is now about **measurement only** (§3) |

What carries over almost untouched: BS.1770 measurement, sampled-then-full analysis,
group probing, the per-item override, cache invalidation and rescan carry-over.

---

## 2. Design overview

```
   ┌── MEASURE ─────────────┐   ┌── DECIDE ───────────────┐   ┌── APPLY ──────────────┐
   │ background, per item   │   │ pure TypeScript         │   │ at play time          │
   │ or group:              │──▶│  video target T_v       │──▶│ AudiobookPlayer /     │
   │  integrated LUFS       │   │  audiobook target T_a   │   │ videoplayer.tsx set   │
   │  peak, spread, mode    │   │  gainDb per key (≤ 0)   │   │ player.volume         │
   └────────────────────────┘   └─────────────────────────┘   └───────────────────────┘
     native module (§3)           LoudnessPlanner.ts            playbackGain.ts helper
```

The middle stage is pure arithmetic with no I/O. It holds all the policy and is fully
covered by Jest.

---

## 3. Measuring loudness — own meter vs ffmpeg

### 3.1 Why it has to be a background pass

The obvious idea is to measure while the item plays, since it is being decoded anyway.
The Expo players don't allow it:

- **`expo-video`** builds Media3 ExoPlayer with a stock `DefaultRenderersFactory` and
  exposes no audio processor hook and no audio session ID.
- **`expo-audio`** offers audio sampling (`setAudioSamplingEnabled`), but on Android it
  is built on `android.media.audiofx.Visualizer`. That needs `RECORD_AUDIO` (the app
  deliberately blocks unused permissions for the Amazon Appstore) and returns a low-rate
  8-bit waveform taken after the volume stage. Not usable for BS.1770.

Measuring during playback would mean forking a player or writing our own. Not worth it
for this feature. So there is a **background measurement pass**, and keeping it cheap is
what §3.4–3.5 are about.

### 3.2 The candidates

All three run inside one local Expo module (`modules/zibo-loudness/`, Kotlin), so none
needs a React Native binding.

- **A — `MediaCodec` + own Kotlin meter.** Demux and decode the audio track only, then a
  hand-written BS.1770-4 meter: K-weighting biquads, 400 ms blocks with 75 % overlap,
  channel weights, gating at −70 LUFS absolute and −10 LU relative, LRA from short-term
  loudness. Roughly 200 lines, but correctness is ours to prove.
- **B — `MediaCodec` + `libebur128`.** The same decode loop, feeding PCM to
  [`libebur128`](https://github.com/jiixyj/libebur128), a plain-C, MIT-licensed
  implementation of EBU R128 (integrated, short-term, momentary, LRA, sample and true
  peak). It is the meter behind many Linux audio tools. Built with CMake through the
  module's `externalNativeBuild`, with a thin JNI shim.
- **C — FFmpeg via an FFmpegKit build.** `-af ebur128=peak=true` (or
  `loudnorm=print_format=json`) does decode and measurement in one command, with
  FFmpeg's software decoders. FFmpeg is the reference everyone else validates against.

In A and B, use Media3's `MediaExtractorCompat` (`media3-exoplayer`, already pulled in
by `expo-video`) rather than the platform `MediaExtractor`. It uses the same container
parsers the video player uses, so "can we measure it" and "can we play it" agree.

### 3.3 Comparison

| | A: MediaCodec + own meter | B: MediaCodec + libebur128 | C: FFmpeg (FFmpegKit) |
|---|---|---|---|
| **Meter correctness** | Ours. Must validate against ffmpeg (±0.3 LU full, ±1 LU sampled) | Established implementation; spot-check only | Reference implementation |
| **Codec coverage** | Whatever the device's decoders handle | Same as A | Everything, including AC-3, DTS and TrueHD on phones |
| **Does coverage match where gain applies?** | **Yes.** The in-app players use the same decoders. A file we can't decode also can't play in-app, falls back to the external player, and gets no gain anyway | **Yes**, as A | Measures files that will only ever play externally. Useful only if external playback is normalised too (dropped, §5.4) |
| **M1 effort (estimate)** | 3–5 days, including a validation harness | 2–4 days: CMake, JNI shim, decode loop | 1–2 days: Gradle line, SAF wrapper, parse output |
| **APK size** | ~0 | Small, tens of KB per ABI (estimate) | ~10–15 MB of `.so` per ABI for a minimal package. `build-apk.yml` builds a universal APK, which carries every ABI |
| **ABIs** | All | All | The maintained fork ([`dev.ffmpegkit-maintained:ffmpeg`](https://central.sonatype.com/artifact/dev.ffmpegkit-maintained/ffmpeg), 6.0/7.1/8.1 LTS lines) reportedly ships **arm64-v8a and x86_64 only, minSdk 24**. Many cheap TV boxes and Fire TV devices run a 32-bit userland. Verify before relying on it |
| **Supply chain** | None | One small C library, vendored at a pinned commit | Upstream FFmpegKit was retired in April 2025 and its binaries pulled. Options are community republishes ([`com.moizhassan.ffmpeg:ffmpeg-kit-16kb`](https://central.sonatype.com/artifact/com.moizhassan.ffmpeg/ffmpeg-kit-16kb), [`io.github.jamaismagic.ffmpeg:ffmpeg-kit-lts-*-16kb`](https://central.sonatype.com/artifact/io.github.jamaismagic.ffmpeg/ffmpeg-kit-lts-full-16kb), the maintained fork above) or building the source-only [FFmpegKitNext](https://github.com/arthenica/ffmpeg-kit-next) in CI. Whichever is chosen: pin, vendor, check 16 KB page alignment |
| **Licence** | None | MIT: attribution | LGPL-3.0: dynamic linking (as shipped), attribution, offer of source. Avoid every `-gpl` variant |
| **Reading `content://` (SAF)** | Standard: `ContentResolver.openFileDescriptor` → extractor | Same | Needs FFmpegKit's `saf:` protocol (`getSafParameterForRead`). That is a FFmpegKit patch, not upstream FFmpeg; confirm the chosen fork kept it |
| **Sampled mode** | Seek and decode N windows in one session | Same | `-ss`/`-t` per window (N invocations) or `atrim` + `concat` in one filter graph |
| **Cancellation / progress** | Our own loop | Our own loop | Session cancel + statistics callback |
| **Speed on weak hardware** | Device decoders, some JNI per-buffer overhead | Same | Software decode. Audio decode is cheap either way, so unknown which wins. **M0 measures it** |
| **Unlocks later** | Nothing beyond measurement | Same; true peak ready if boost (M6) needs it | File rewriting (dropped), measuring files that play externally. In theory the Media3 FFmpeg audio decoder could close the in-app codec gap, but `expo-video` doesn't let us plug in a renderer, so not without forking it |

### 3.4 Recommendation

**B, with C as the M0 bake-off competitor.**

- In the in-app world, B's codec coverage is exactly the right size. It measures what
  the players can play, which is the only place a gain can be applied. FFmpeg's main
  advantage, decoding everything, mostly buys measurements we can't use.
- B gets reference-grade numbers without FFmpeg's size, licence or supply-chain costs,
  and it runs on 32-bit devices, which matters for the low-end TV boxes this feature
  most needs to work on.
- A is the fallback if putting a CMake build into the Expo module turns out to be
  awkward. The meter is well specified; it just needs validating.

**Choose C instead if** M0 shows any of the following:

1. `MediaCodec` throughput on the slowest target device is too low (under ~8× realtime
   for audio-only decode) and FFmpeg is clearly faster.
2. `MediaExtractorCompat` + `MediaCodec` fails on a meaningful share of files that the
   in-app player *does* play. That would be surprising, since they share decoders.
3. The project decides to normalise external playback after all (§5.4). Then measuring
   AC-3/DTS on phones matters.

And only if the 32-bit gap, the APK size and the fork's provenance are acceptable at
that point. Make the call at the end of M0, before M1 starts. Building one path and
switching later means paying for both.

### 3.5 The module's surface

```ts
// modules/zibo-loudness/index.ts
export interface LoudnessResult {
  /** Gated integrated loudness, LUFS (ITU-R BS.1770-4). */
  integratedLufs: number;
  /** Highest sample peak, dBFS (true peak if the meter offers it). Needed only for boost (M6). */
  peakDbfs: number;
  /** Loudness range, LU. Informational. */
  loudnessRangeLu: number;
  /** Seconds of audio actually analysed / total track duration. */
  analysedSeconds: number;
  durationSeconds: number;
  mode: 'sampled' | 'full';
  /** Std-dev of per-window loudness, LU. High ⇒ the sample is unreliable. */
  spreadLu: number;
}

export function analyse(
  contentUri: string,
  opts: { mode: 'sampled' | 'full'; windows?: number; windowSeconds?: number },
): Promise<LoudnessResult>;

export function cancel(): void;
```

The surface is the same whichever candidate wins, so M2 onward don't depend on the
choice.

### 3.6 Sampled and full measurement

**Sampled (default):** decode `N` evenly spaced windows between 5 % and 95 % of the
track (skipping intros and credits). Defaults `N = 12`, `W = 15 s`, so 3 minutes of
audio whether the item is a 22-minute episode or a 3-hour film. BS.1770 gating is
per-block, so a sampled set of blocks estimates the gated mean without bias.

**Full:** decode the whole track. Now that every item gets its exact gain, there is no
"near the boundary" case to escalate for. Full mode is used only when:

- `spreadLu > maxSpreadLu` (default 4 LU): the item is too dynamic to trust a sample;
- the item is shorter than `N × W` (cheaper to measure it all);
- the user asks for a precise re-analysis.

A ±1 LU sampled error is at the edge of what anyone notices, so it is acceptable for the
rest.

**Cost estimates** (assuming ~40× realtime audio decode on a modern phone and ~10× on a
cheap TV box; **to be measured in M0**):

| Item | Sampled | Full |
|---|---|---|
| 22 min episode, phone | ~4 s | ~33 s |
| 2 h film, cheap TV box | ~18 s | ~12 min |
| 10 h audiobook, cheap TV box | ~18 s | ~60 min |

### 3.7 Groups — measure fewer things

- **TV seasons:** measure a probe set (first, middle, last episode). If they agree within
  `groupCohesionLu` (default 1.5 LU), every episode inherits the mean. Otherwise measure
  each episode. A 200-episode show costs ~27 analyses, not 200.
- **Audiobooks:** always **one gain per book** (`folderKey`), like ReplayGain album gain,
  so a whispered chapter is not raised to match a loud one. Measure two or three parts
  and average them; measure every part of a short book.
- **Films and Personal videos:** measured individually. Personal videos (YouTube
  downloads, home videos) vary too much for grouping to be safe.

---

## 4. Deciding targets and gains

Pure TypeScript in `src/scripts/LoudnessPlanner.ts`.

### 4.1 Two targets, not three

The request is that switching between programmes needs no volume change. A film followed
by a TV episode is exactly that switch, so **films, TV and Personal videos share one
video target `T_v`**. Audiobooks get their own target `T_a`: spoken word listened to in
long sessions, usually not alternated with video.

### 4.2 Choosing the target when gain can only go down

Both players clamp volume to 0…1, so every gain must be ≤ 0 dB. Anything quieter than
the target stays as it is. So the target is a trade-off:

- **Too high:** many items are left quieter than everything else, the problem we're
  solving.
- **Too low:** everything is turned down so far that phone and TV speakers run out of
  headroom even at full device volume.

Modes, per target:

| Mode | Target | Notes |
|---|---|---|
| `auto` *(default)* | `max(P10, floorLufs)`: the 10th percentile of measured loudness, but never below a floor | Roughly 90 % of items line up exactly; the quietest ~10 % stay a little quiet. Floor defaults (guesses, tune in M0): **−26 LUFS for video, −20 LUFS for audiobooks** |
| `standard` | −23 LUFS (EBU R128) or −24 (ATSC A/85) | For users who want a fixed reference that doesn't move as the library grows |
| `custom` | User-entered LUFS | Escape hatch |

The earlier plan's `minimise-work` and `library-median` modes are dropped. The first
existed to avoid touching items, which no longer costs anything. The second leaves half
the library below target when gain can't go up. Median comes back as an option if boost
(M6) is built.

`auto` needs at least `MIN_ITEMS_FOR_LIBRARY_TARGET = 8` measured items for that target.
Below that it uses `standard`.

The target is re-planned for free whenever new measurements arrive. Nothing is baked in
anywhere.

### 4.3 Computing the gain

```ts
export type LoudnessStatus = 'unmeasured' | 'adjusted' | 'below-target' | 'overridden';

export function computeGain(
  lufs: number,
  target: number,
  opts: { maxCutDb: number /* default 20 */ },
): { gainDb: number; status: LoudnessStatus; shortfallDb?: number };

/** Linear player volume for a gain in dB, clamped to the players' 0…1 range. */
export function gainToVolume(gainDb: number): number; // 10^(gainDb/20), clamped
```

1. `raw = target − lufs`.
2. `raw ≤ 0` → `{ gainDb: max(raw, −maxCutDb), status: 'adjusted' }`. The cut is capped
   so a broken measurement can never silence an item.
3. `raw > 0` → `{ gainDb: 0, status: 'below-target', shortfallDb: raw }`. The item is
   played at unity and listed as too quiet to fix (until M6).
4. A `gainDbOverride` on the item wins over all of this (§5.3).

### 4.4 What the user sees

After analysis, one line per target, e.g.:

> *Video: 612 items measured, target −25.1 LUFS. 548 levelled, **64 still quieter** (up to
> 4.2 dB). Audiobooks: 38 books measured, target −19.0 LUFS, all levelled.*

The "still quieter" list is the evidence for or against building boost (M6).

---

## 5. Applying the gain

### 5.1 Where it goes

A small shared helper, `src/scripts/playbackGain.ts`, turns a key into a player volume:

```ts
/** Volume (0…1) for a media key, or 1 when normalisation is off or the item is unmeasured. */
export function playbackVolumeFor(key: string, state: Pick<RootState, 'libraryReducer' | 'settingsReducer'>): number;
```

It takes state as a parameter, so `AudiobookPlayer` can pass `librarySink.getState()`
(it must not import `@/store/store`, see AGENTS.md) and the video screen can pass the
store's state.

- **Audiobooks** — `AudiobookPlayer.play()` (`src/scripts/AudiobookPlayer.ts`). The
  singleton reuses one `expo-audio` player across books, so set `player.volume` on
  **every** book load, back to 1 when there is no data. Key: `audiobook:<folderKey>`.
  Book-level, so part changes need nothing.
- **Video** — `src/app/videoplayer.tsx`, in the `useVideoPlayer` setup callback (next to
  `timeUpdateEventInterval`). Key: `movie:`, `episode:` or `personal:<parsedPath>`. "Play
  next" goes through `router.replace`, which remounts the screen, so the next episode gets
  its own volume without extra code.

Neither player screen has a volume control today, so the gain owns `player.volume`. Checked
in the SDK 55 sources: `expo-audio`'s duck/regain on audio focus saves and restores the
volume we set (`Playable.setVolume` updates `previousVolume`), and `expo-video` restores
`userVolume` after unmuting. The gain survives interruptions. M0 confirms this on a
device.

### 5.2 One-time user adjustment

Turning on normalisation makes most of the library quieter. Say so in the setting's
description ("you may want to raise your device volume once"). Turning it off restores
unity volume immediately.

### 5.3 Per-item override

`gainDbOverride?: number` on `IMediaOverride` (`src/store/libraryReducer.ts`), additive
like every other override: setting it wins, clearing it returns to the computed gain,
nothing measured is lost. Clamped to the same ≤ 0 dB range while gain is
attenuation-only. Exposed as a slider in `src/app/edititem.tsx`, showing measured LUFS
and the computed gain.

### 5.4 External playback is not normalised

When `videoPlayer` / `audiobookPlayer` is set to `external`, or the in-app player falls
back to the external app (`videoplayer.tsx` / `player.tsx` "Open in external player"),
the item plays at its own level.

The earlier plan's mechanism for this (setting system volume before the intent, then
restoring it) needs a native volume module, `MODIFY_AUDIO_SETTINGS`, reference-volume
tracking and restore-on-resume. That is a lot of machinery for what is now the minority
path, so it is **not planned**. It could come back as M6 if users who choose the external
player ask for it. It is also the scenario where FFmpeg's wider codec coverage would earn
its place (§3.4).

### 5.5 HDMI passthrough

On an Android TV box sending AC-3/E-AC-3 as a bitstream to an AV receiver, ExoPlayer
never decodes the audio and **ignores `volume`**. The receiver owns the level, so
normalisation silently does nothing. M0 checks whether this happens with `expo-video`'s
default audio sink. If it does, detect it (HDMI output reporting encoded-surround support
plus an AC-3/E-AC-3 track) and say in the settings status line that normalisation can't
apply on this output. Don't silently fail.

---

## 6. Milestones

### M0 — Feasibility spike and measurement bake-off *(2–3 days, gating)*

On the slowest target device available (ideally a 32-bit Fire TV or cheap TV box) and a
mid-range phone:

1. **Bake-off.** Throwaway harness running candidate B (`MediaExtractorCompat` +
   `MediaCodec` + `libebur128`) and candidate C (an FFmpegKit fork, `-af ebur128`) on the
   same files: MKV/AC-3, MKV/DTS, MP4/AAC, MP3, M4B, a YouTube WebM/Opus. Record realtime
   factor, whether each could open the SAF URI and decode it at all, and the LUFS each
   reports. Note which ABIs the FFmpeg AAR actually contains.
2. **Players.** Set `player.volume` in both players and confirm the level changes and
   survives: audio-focus duck and regain, a phone call, lock-screen play/pause for
   audiobooks, play-next for episodes.
3. **Passthrough** (if a TV box + receiver is available): does `volume` have any effect
   on an AC-3 track?
4. **Floors.** Play items at −26 / −20 LUFS on a phone speaker at full volume: loud
   enough?

**Exit:** the measurement path is chosen (§3.4) and written into this doc, and
`player.volume` works as described in §5.1.

### M1 — Measurement engine

- Scaffold `modules/zibo-loudness/` (`npx create-expo-module@latest --local`).
- Path B: vendor `libebur128` at a pinned commit, CMake via `externalNativeBuild`, JNI
  shim (`init(channels, rate)`, `addFrames(float[])`, `integrated()`, `peak()`, `lra()`).
  Decode loop: `MediaExtractorCompat` → async `MediaCodec` → float PCM → meter. Channel
  layout mapped so 5.1 surrounds get their BS.1770 weights.
- Sampled and full modes, cancellation, progress events (`sendEvent`).
- Validate against `ffmpeg -af ebur128` on a desktop for a reference set, including the
  EBU test tones. Tolerance ±0.3 LU full, ±1 LU sampled.
- If path C was chosen instead: Gradle dependency (pinned, vendored), `saf:` wrapper,
  parse the `ebur128` summary, LGPL attribution in the About screen.

**Exit:** `analyse()` matches the reference within tolerance.

### M2 — Data model, persistence, carry-over

```ts
export interface ILoudnessEntry {
  lufs: number;
  peakDbfs: number;
  mode: 'sampled' | 'full' | 'group-inherited';
  spreadLu: number;
  /** `${size}:${lastModified}` when available, else `${size}`. */
  fingerprint: string;
  measuredAt: number;
  /** Group key this was inherited from (e.g. `show:<name>#S2`), for 'group-inherited'. */
  groupKey?: string;
}
```

- `loudness: Record<string, ILoudnessEntry>` in `libraryReducer`, keyed by the existing
  namespaced override keys (`movie:`, `episode:`, `personal:<parsedPath>`,
  `audiobook:<folderKey>`). Reducers `setLoudnessEntries` (batched), `clearLoudness`,
  `clearLoudnessForKey`; selectors `selectLoudness`, `selectLoudnessForKey`.
- Persistence: a new `loudness` row in `LibraryStore`'s `kv` table. Add it to `KV_KEYS`
  and `KV_KEYS_ADDED_LATER`; no `LIBRARY_STORE_VERSION` bump, the same way
  `watchProgress` was added.
- Rescan carry-over in `FileScanner.scanAllSources`, beside the existing poster/metadata
  carry-over: keep entries whose fingerprint still matches. Without it every rescan
  throws away hours of analysis.
- Include `loudness` in `ImportExportService`'s JSON export/import, so a reinstall or
  second device doesn't redo it. A `smb.json` sidecar field is optional and can wait.

**Exit:** measurements survive restart, rescan and export/import (Jest, following the
existing `LibraryStore` and `FileScanner` tests).

### M3 — The planner *(pure TS)*

`src/scripts/LoudnessPlanner.ts`: `percentileTarget`, `resolveTarget` (modes, floor,
minimum sample), `computeGain`, `gainToVolume`, `groupCohesion`, `selectProbeSet`,
`planLibrary` → per-key `{ gainDb, status }` plus the §4.4 summary.

**Exit:** Jest suite in `src/scripts/__tests__/LoudnessPlanner.test.ts` covering empty
library, one item, identical items, bimodal distribution, floor clamping, `maxCutDb`,
below-target shortfalls, overrides, the minimum-sample fallback, and cohesive vs mixed
seasons.

### M4 — Applying gain

- `src/scripts/playbackGain.ts` (§5.1) and its Jest tests.
- `AudiobookPlayer.play()` and `videoplayer.tsx` set `player.volume`.
- `gainDbOverride` on `IMediaOverride`, slider in `edititem.tsx`.
- Log the applied gain per item through `logger` so it shows in Debug Logs.

**Exit:** on a device, a known-loud and a known-quiet film back to back need no volume
change; same for two audiobooks; the level holds through an audio-focus interruption.

### M5 — Orchestration and settings

- `src/scripts/LoudnessService.ts`, singleton (`getInstance()`), talking to the store only
  through `librarySink`:
  - persistent queue of unmeasured or stale keys, ordered by likely-to-be-played-next
    (resume progress, recently opened, recently added);
  - group probing (§3.7) and sampled → full escalation (§3.6);
  - one analysis at a time, paused while a scan or thumbnail generation runs, and while
    a video is playing on low-end devices;
  - cooperative cancellation like `FileScanner.cancelScan()`;
  - a per-session budget by default, with an opt-in "analyse everything now".
- Progress: an `'analysing'` phase with done/total in `scanReducer`'s `ScanProgress`,
  reusing the existing progress UI.
- Settings: a new **Audio normalisation** category page:
  - `audioNormalisation: boolean` (default **off** for the first release: analysis costs
    battery and makes things quieter, so it should be a choice);
  - target mode and value for video and for audiobooks (§4.2);
  - analysis mode (`sampled` / `full`) and per-session budget;
  - **Analyse library now**, **Re-analyse everything**, **Clear loudness data**;
  - the summary line (§4.4) and capability status (e.g. passthrough detected).
- Edit mode: measured LUFS and gain on an item; a badge on below-target items.

**Exit:** a user can turn it on, watch it work through the library in the background
without the UI stalling, and see how many items were levelled.

### M6 — Optional follow-ups *(only if wanted after M5)*

- **Boost for quiet items.** Only if the below-target list from §4.4 is long enough to
  matter. Two routes, neither available through the Expo players today:
  - `android.media.audiofx.LoudnessEnhancer` attached to the player's audio session
    (gain in millibels, compresses rather than clips). Needs the session ID, which
    neither `expo-video` nor `expo-audio` exposes. That means a patch (`patch-package`)
    or a fork.
  - Raise the system media volume by the nearest step at or above the needed boost while
    our player is active, and trim the rest with `player.volume`. Exact, no fork, but it
    brings back system-volume handling (restore on stop/pause and when the app
    backgrounds), which is fiddly with background audiobook playback.

  With boost, `library-median` becomes a sensible target mode, and the clip guard (peak +
  headroom) returns.
- **Normalise external playback** with the system-volume preset (§5.4), if users who
  choose the external player ask for it. This is where FFmpeg's codec coverage would
  start to matter.

---

## 7. Performance and battery guard rails

1. Analysis never blocks the UI, a scan, or (on low-end devices) playback. One at a time.
2. Sampled by default; full only when the sample is unreliable or the user asks.
3. Groups before members: a cohesive season costs 3 analyses, not 30.
4. Fingerprint cache + rescan carry-over: each file version is measured once.
5. Session budget with a persistent queue, so work resumes next time.
6. If M0 shows decode slower than ~4× realtime on a device, measurement there defaults to
   "only while charging" rather than grinding.

---

## 8. Dropped from the earlier plan, and why

| Dropped | Why |
|---|---|
| System-volume preset before handoff (A1) and its native module, `MODIFY_AUDIO_SETTINGS`, reference-volume tracking | The in-app players apply exact gain. Kept only as an M6 idea for external playback |
| ReplayGain / R128 tagging | Only helped external players that read tags |
| `global_gain` patching (mp3gain technique) for audiobooks | Baked gain into files because we couldn't apply it at playback |
| `loudnorm` re-encoding of video (old M7), with its atomic write-verify-swap, free-space and generation-loss handling | Same reason; plus it made the target "sticky" because gain was baked in. Everything now re-plans for free |
| Media3 Transformer evaluation | Was for file rewriting |
| Deadband as the "touch or don't touch" rule | Applying gain is free, so every item gets its exact gain |
| Per-type film vs TV targets | Contradicts "no volume change between programmes" |

These would come back only if external playback became the main path again.

---

## 9. Testing

Automated (`npx jest --ci --watchAll=false`): everything in M3, plus `playbackGain`,
`LibraryStore` persistence of `loudness`, rescan carry-over in `FileScanner`, and
`ImportExportService` round-trip. Follow the existing `librarySink` fake-store pattern.

Manual, on hardware (**can't be verified in CI or a sandbox**: SAF, native decode and
playback are all involved):

- The M0 bake-off and accuracy against desktop ffmpeg.
- Sampled vs full agreement across ~20 real library items.
- Level consistency across film → episode → Personal video, and across audiobooks.
- Audio focus, phone call, Bluetooth, lock screen, play-next.
- HDMI passthrough on a TV box with a receiver.
- Battery and thermals during a bulk analysis run on a low-end device.

Per AGENTS.md, `npm run typegen`, `npx tsc --noEmit`, `npm run lint` and Jest must pass
for every milestone.

---

## 10. Open questions

1. **B or C?** Answered by the M0 bake-off (§3.4). The main unknowns are relative decode
   speed on weak hardware and whether a usable 32-bit FFmpeg build exists.
2. **Floor values.** −26 LUFS (video) and −20 LUFS (audiobooks) are guesses. M0 step 4
   and real use should tune them.
3. **How many items end up below target?** Decides whether boost (M6) is worth a patch or
   fork of the Expo players.
4. **Does `expo-video` pass AC-3/E-AC-3 through over HDMI by default**, making `volume`
   a no-op? If so, how common is that setup among users?
5. **Does `lastModified` come back reliably for SAF entries** for the fingerprint? The
   plan already falls back to size alone.
6. **Multi-track files.** v1 measures the default audio track. If the user picks another
   language with the track picker, the gain may be slightly off. Measuring each track is
   possible later; probably not worth it.
7. **Group cohesion threshold** (1.5 LU) is a guess; check against a real multi-season
   library during M5.
