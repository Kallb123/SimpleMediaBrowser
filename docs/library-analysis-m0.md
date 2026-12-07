# Library analysis — M0 runbook and results

M0 of the [library analysis plan](./library-analysis-plan.md) (PR #202) is a feasibility spike that
has to run on real devices. This document says how to run it with the **Analysis lab** and where to
write down what it found. The milestone's exit criteria (plan §10):

> Measurement path chosen and written into §4; compatibility verdicts match the player on the test set.

Nothing here changes how the app scans, plays or stores anything. The lab only reads the files you
point it at.

---

## 1. What is in the build

| Piece | Where | What it does |
|---|---|---|
| Native spike module | `modules/zibo-media-analysis/` (Kotlin + vendored `libebur128`) | `deviceProfile`, `probe` (Media3 `MetadataRetriever`, the player's own extractors), `checkSupport` (ExoPlayer's renderer capability check, from the real formats **and** from the stored facts alone), `decodeTest` (`MediaCodec`, ~2 s audio + ~1 s video), `measureLoudness` (meter **B**: `MediaCodec` + `libebur128`), `measureLoudnessFfmpeg` (meter **C**: FFmpegKit, opt-in build only) |
| Lab logic | `src/scripts/analysisLab.ts` (+ Jest tests) | Sampling windows (§6.3), predicted outcome and issue codes (§5.2), player / manual / facts cross-checks, loudness agreement, report summary and CSV |
| Analysis lab screen | `src/app/analysislab.tsx`, opened from **Settings → Troubleshooting → Developer → Library analysis lab** | Runs a test set, cross-checks against `expo-video`, volume test, desktop reference import, JSON + CSV export |
| Desktop reference | `scripts/analysis-reference.mjs` | `ffprobe` + `ffmpeg -af ebur128` over the same test files, full and with the same sampling windows |

### Getting an APK

- **Without FFmpeg (meter B only):** the normal PR build. Add the `build-apk` label to the PR; the
  APK is a run artifact of *React Native CI/CD*.
- **With FFmpeg (bake-off B vs C):** run *React Native CI/CD* by hand (Actions → Run workflow) on
  this branch with **analysisFfmpeg** ticked, or build locally with
  `eas build --platform android --profile analysis-lab --local`. Both set
  `ZIBO_ANALYSIS_FFMPEG=1`, which adds the `dev.ffmpegkit-maintained:ffmpeg:7.1.7` AAR (about
  23 MB, LGPL-3.0). Never ship this variant.
- That AAR carries **arm64-v8a and x86_64 only**, minSdk 24. On a 32-bit device (many Fire TV
  sticks and cheap boxes) the FFmpeg meter can't load and the lab shows it as unavailable. That is
  itself an answer to plan §4.2's ABI row: meter C can't run on those devices at all.

The device card at the top of the lab says whether the running build has the FFmpeg meter.

---

## 2. Test set

Put the files in one folder per storage type you want timed (internal storage, MicroSD, network
share). Copy the **same** files into each folder so probe times are comparable. Aim for:

| # | File | Why |
|---|---|---|
| 1 | MKV, H.264 + AC-3 5.1 | AC-3 decodes on TVs, often not on phones |
| 2 | MKV, H.264 + DTS | The classic silent video on phones |
| 3 | MKV, HEVC Main 10 | Decoder profile limits on cheap boxes |
| 4 | MP4, Dolby Vision (profile 5 or 8) | DV → HEVC fallback, HDR display caps |
| 5 | MP4, H.264 + AAC stereo | Baseline: should just work |
| 6 | WebM, VP9 + Opus | Software vs hardware VP9 |
| 7 | MKV with SRT + ASS + PGS subtitles | `subtitles-unsupported`, `subtitles-basic-styling` |
| 8 | MKV with two audio tracks, default not first | Default/preferred track handling |
| 9 | A video with an `.srt` next to it | Sidecar subtitles (not detected by the lab; noted for M2) |
| 10 | MP3 audiobook part, M4B audiobook | Audiobook path |
| 11 | A long film (≥ 2 h) and a 10 h M4B | Full-mode cost on weak hardware |
| 12 | EBU R128 test tones (EBU Tech 3341 set, e.g. `seq-3341-1-16bit.wav` … `-7`) | Meter accuracy; expected −23.0 LUFS (±0.1) |
| 13 | AVI, MPEG-4 Part 2 + MP3 | Loads in expo-video but fails once playback starts (seen on a Pixel 6) |
| 14 | Anything you know fails in-app today | Ground truth for the error codes |

---

## 3. Procedure

### 3.1 Desktop reference (once)

```bash
node scripts/analysis-reference.mjs /path/to/test-set --out reference.json
```

Needs `ffmpeg` and `ffprobe` on the PATH. Copy `reference.json` to the device.

### 3.2 On each device (the target first: the Amazon Fire HD tablet; then a faster phone for comparison)

1. Open **Settings → Troubleshooting → Library analysis lab**. Note the device card (ABIs,
   64-bit process, HDR types, audio outputs and their encodings).
2. **Add test folder** for each storage type and label it (`internal`, `microSD`, `network`).
3. Stages: leave the defaults (decode test, ebur128 sampled, player cross-check) on. Turn on
   **ebur128 full** for the bake-off run, and the two **FFmpeg** stages on the FFmpeg build.
   **Measure true peak** is off by default: it is most of libebur128's CPU time and the plan
   needs it only for boost. Do one run with it on to see what it costs on the device; the
   `*_meter_ms` CSV columns show time spent in the meter and `*_extract_ms` time spent reading
   samples from the file; the rest of `*_wall_ms` is the codec. For the FFmpeg meter, `*_rtf` is
   the single decode-and-measure pass, while `*_wall_ms` also includes the 12 one-window runs
   that compute the spread.
   The lab keeps the screen on during a run: locking the device can lose the decoder (the system
   reclaims codecs from background apps), so do not lock it mid-run.
4. **Run.** Full-mode stages on the long files take a while on a TV box: that time is itself a
   result.
   The player cross-check loads each video muted and plays it for up to 6 s. A file that loads
   but errors or never advances shows as a player mismatch.
5. For each video, play it for real (in the normal app, or the lab's volume-test player) and set
   the card's **manual observation**: played fine / black screen / silent / no subtitles /
   failed to open / stutters / wrong colours. This is the ground truth for Q1.
6. **Load desktop reference** (`reference.json`).
7. **Volume test** (Q3–Q5), see §3.3.
8. **Export report** to a folder; attach the JSON and CSV to the PR or issue.

### 3.3 Volume test

For one video and one audiobook file:

- Play at **0.5** and watch the live readback while you: pull down a notification with sound
  (duck), take or fake a phone call, lock the screen and use the lock-screen controls, unlock.
  Use **Add note** to mark each event. Pass: the readback is back at 0.5 after each one.
- **HDMI passthrough** (TV box + AV receiver, if available): play file 1 (AC-3) at 0.5, then 1.0.
  Pass for "volume applies": the receiver gets quieter at 0.5. If it does not, the device card's
  HDMI output should list `AC3`/`E_AC3` encodings, and normalisation needs the "can't apply on
  this output" note (plan §8.4).
- **Floors:** play a typical loud film and a typical audiobook at the **floor** preset (gain to
  −26 LUFS video / −20 LUFS audiobook, from the ebur128 measurement) on a phone speaker at full
  device volume. Pass: comfortably loud enough.
- **Floors and quiet files:** volume can only turn a file down. A file measured quieter than the
  floor plays at 1.0 and stays that much quieter than files turned down to the floor; the panel
  says so. First Pixel 6 run: two Paw Patrol episodes measured −23.3 and −32.0 LUFS. At the
  −26 floor the loud one went to 0.73 and the quiet one stayed at 1.0, 6 dB quieter, which was
  audible. Levelling them by turning down only would need a target at or below −32 LUFS, so the
  real question for Q5 is whether −32 (or the library's P10) is loud enough at full device
  volume on the Fire HD, or whether boost (plan M8) is needed.
- **Auto target:** the **Auto** preset plays at the plan's `auto` target (§7.2): `max(P10, floor)`
  over every file of the same kind measured in this run, or −23 LUFS with fewer than 8
  measured. That is what normalisation would actually do; **Floor** stays as the fixed −26 / −20
  for the floor question. Run the lab over the whole library (or a large, representative part)
  first, so P10 means something.

Play-next can't be tested before M7 (the real player sets the volume in its setup callback, and
play-next remounts the screen), so it is not part of M0.

---

## 4. Results

Fill in one column per device. Numbers come from the lab's summary panel or the CSV.

### 4.1 Devices

| | Device 1 | Device 2 |
|---|---|---|
| Model / Android (SDK) | | |
| ABIs / 64-bit process | | |
| HDR types | | |
| Audio outputs (encodings) | | |
| Build (with / without FFmpeg) | | |

### 4.2 Q1 — Compatibility

| | Device 1 | Device 2 |
|---|---|---|
| Files where the prediction disagrees with the manual observation | | |
| `expo-video` `isSupported` mismatches (player cross-check) | | |
| `live` vs `fromFacts` mismatches (stored facts missing a field) | | |
| Silent-video files caught by `no-audio-decoder` / the 2 s decode test | | |
| Probe time per file, median / p90 — internal | | |
| — MicroSD | | |
| — network share | | |

### 4.3 Q2 — Measurement bake-off

| | Device 1 | Device 2 |
|---|---|---|
| B sampled: realtime factor min / median | | |
| B full: realtime factor min / median | | |
| C sampled: realtime factor min / median | | |
| C full: realtime factor min / median | | |
| B decode failures (files) | | |
| C decode failures (files) | | |
| B full vs desktop: max \|Δ\| LU (target ±0.3) | | |
| B sampled vs desktop sampled: max \|Δ\| LU (target ±1) | | |
| C full vs desktop: max \|Δ\| LU | | |
| EBU 3341 tones, B: max \|Δ\| from −23.0 | | |
| FFmpeg AAR ABIs present / SAF access worked | | |

### 4.4 Q3–Q5 — Players, passthrough, floors

| | Device 1 | Device 2 |
|---|---|---|
| `expo-video` volume survives duck / call / lock screen | | |
| `expo-audio` volume survives duck / call / lock screen | | |
| HDMI passthrough: does `volume` change the receiver level on AC-3? | | |
| −26 LUFS video floor loud enough at full volume (phone speaker) | | |
| −20 LUFS audiobook floor loud enough | | |

### 4.5 Decision

Rule from plan §4.3: keep **B** unless `MediaCodec` audio decode is under ~8× realtime on the
weakest device **and** FFmpeg is clearly faster, or the project decides to normalise external
playback. The compatibility check stays on `MediaCodec` either way.

- **Meter chosen:** _B / C_ — because …
- **Verdicts match the player on the test set:** _yes / no_ — mismatches and what M1 changes for them …
- **Floors:** keep −26 / −20, or …
- **Passthrough:** …

Write the outcome into plan §4.3 and close open questions 2, 3, 5 and 7 (plan §14) where the
results answer them.
