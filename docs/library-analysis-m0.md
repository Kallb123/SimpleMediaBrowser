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
  says so. First Pixel 6 run: two episodes of the same children's series measured −23.3 and −32.0 LUFS. At the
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
| Model / Android (SDK) | Amazon Fire HD (runs 2026-12-09 and 2026-12-11, app 2.7.0; model and SDK not in the CSV) | |
| ABIs / 64-bit process | | |
| HDR types | | |
| Audio outputs (encodings) | | |
| Build (with / without FFmpeg) | With FFmpeg | |

### 4.2 Q1 — Compatibility

| | Device 1 | Device 2 |
|---|---|---|
| Files where the prediction disagrees with the manual observation | 1 of 5 checked. An H.264 MKV with AC-3 + MP2 audio (a DVB recording) plays with sound, but was predicted silent (no audio track supported) and, from the first build's decode test, without picture (fixed since, see below). Agreed: two AC-3 MKVs silent; an HEVC Main 10 MP4 and an AV1 MKV won't play in-app (the AV1 one was first marked "played fine" by mistake) | |
| `expo-video` `isSupported` mismatches (player cross-check) | 0 in both runs. One playback failure: the HEVC Main 10 MP4 (`exceeds-capabilities`): `OMX.MTK.VIDEO.DECODER.HEVC` failed, matching the prediction | |
| `live` vs `fromFacts` mismatches (stored facts missing a field; CSV `facts_mismatches` from M1) | | |
| Silent-video files caught by `no-audio-decoder` / the 2 s decode test | 16 of 55 (10 DTS, 6 AC-3), same in run 2: no decoder at all (`createDecoderByType` fails). They play in an external player | |
| Probe time per file, median / p90 — internal | | |
| — MicroSD | Run 1: 1.0 s / 4.3 s, max 5.7 s. Run 2: 1.0 s / 4.2 s, max 6.8 s (the slow ones are the large 1080p MP4s) | |
| — network share | | |

### 4.3 Q2 — Measurement bake-off

| | Device 1 | Device 2 |
|---|---|---|
| B sampled: realtime factor min / median | 4.7 / 7.8 (stereo 5.5 / 11.1, 5.1 4.7 / 5.6); 9–39 s per film, 15 min for the 39 films | |
| B full: realtime factor min / median | Not run: too slow to finish on the device (see below) | |
| C sampled: realtime factor min / median | 2.9 / 8.1 (on the 39 files B measured: 2.9 / 10.9). Slower than B on the large 5.1 MP4s | |
| C full: realtime factor min / median | Not run, as B full | |
| B decode failures (files) | 16 (every AC-3 / DTS file: no platform decoder) | |
| C decode failures (files) | 0 | |
| B full vs desktop: max \|Δ\| LU (target ±0.3) | | |
| B sampled vs desktop sampled: max \|Δ\| LU (target ±1) | | |
| C full vs desktop: max \|Δ\| LU | | |
| EBU 3341 tones, B: max \|Δ\| from −23.0 | | |
| FFmpeg AAR ABIs present / SAF access worked | Yes / yes | |

Not run on device 1 yet: the full-mode stages, the desktop reference and the EBU tones, so the
accuracy rows are empty. B and C sampled agree to within 0.10 LU on all 39 files both measured,
which is FFmpeg's 0.1 LU rounding.

Device 1 notes:

- B's meter time grows faster than the channel count: about 1.7 s for 180 s of stereo, 8.8 s for
  180 s of 5.1 (5× the time for 3× the channels).
- All files were on MicroSD. On the large 1080p MP4s, reading the samples (`extract_ms`, 11–18 s) costs more than the meter
  and the codec together, for both meters. The same files take 4–5 s to probe.
- The first lab build's decode test failed the HEVC Main 10 MP4 (a `YUV_420_888` `ImageReader`
  can't take 10-bit output) and timed out on the DVB-recording MKV (H.264 decoding at 4.9×
  realtime but never reaching the start point, probably a file with no seek index). The HEVC
  file fails in-app anyway (its track is `exceeds-capabilities`), so that prediction held for the
  wrong reason; the MKV plays, so that one was a false error. The decode test now renders into a
  `PRIVATE` `ImageReader`, renders from where the seek landed when that is far before the start,
  and reports `inconclusive` when it runs out of time before reaching the start.
- The same MKV's audio verdict is still wrong: the check found no playable audio track, yet it
  plays with sound. Its two tracks are AC-3 (default) and MP2; AC-3 has no decoder on this device,
  so the player is most likely using the MP2 track. To do: re-run it with the new
  `track_support` CSV column to see the verdict per track, and fix the check in M1.
- **Run 2 (2026-12-11, app 2.7.0, the decode-test fixes from #284):**
  - The DVB-recording MKV (AC-3 + MP2) now passes the video decode test (4.0× realtime), so the
    seek fix worked. The new `track_support` column explains the wrong audio verdict: Media3 rates
    the MP2 track `exceeds-capabilities`, not `unsupported-subtype`, and the check counts that as
    unplayable. ExoPlayer's default track selector still plays an audio track that exceeds
    capabilities when nothing better is there, so in M1 an `exceeds-capabilities` **audio** track
    must count as playable (likely to work), not as `no-audio-decoder`.
  - The 10-bit HEVC MP4 still fails the video decode test, now with `CodecException -61` from the
    MTK decoder rather than the `ImageReader` format error. The player fails the same way
    (`OMX.MTK.VIDEO.DECODER.HEVC` failed), so this is now a real failure that the test and the
    player agree on. For video, `exceeds-capabilities` stays unplayable.
  - **Fixed in M1:** an `exceeds-capabilities` audio track now counts as playable, and the lab
    decode-tests (and measures) the tracks the player will try rather than the file's default:
    for the DVB-recording MKV that is the MP2 track, so it is now predicted to play with
    `preferred-audio-unsupported` only. Files with no playable audio track (the AC-3 and DTS ones)
    no longer get an audio decode test, so they show `no-audio-decoder` without `decode-failed`.
    Needs a re-run on the Fire HD to confirm.
  - The AV1 MKV is `exceeds-capabilities` for video and predicted `no-video-decoder; may-stutter`,
    yet its decode test passes at 0.2× realtime (a software decoder). That is far too slow to
    play, which matches the in-app failure.
  - B and C sampled again agree to within 0.10 LU (39 files). Both ran slower than in run 1
    (B 2.8 / 6.0, C 1.7 / 3.5), with B's meter time up about 5× (median 9.9 s per file), which
    fits **Measure true peak** being on for this run. B sampled took 23 min for 39 films, C
    sampled 82 min for 55.
  - The full-mode stages were too slow to finish on the Fire HD, so measurement stays sampled
    (plan §6.3).
- Library loudness (C sampled, 55 films): −38.8 to −14.9 LUFS, median −23.6, P10 −31.4. At the
  −26 floor, 14 films are quieter than the target, by up to 12.8 LU (a 1950s film at −38.8,
  which both meters agree on).

### 4.4 Q3–Q5 — Players, passthrough, floors

| | Device 1 | Device 2 |
|---|---|---|
| `expo-video` volume survives duck / call / lock screen | | |
| `expo-audio` volume survives duck / call / lock screen | | |
| HDMI passthrough: does `volume` change the receiver level on AC-3? | | |
| −26 LUFS video floor loud enough at full volume (phone speaker) | Yes (Fire HD speaker, see below) | |
| −20 LUFS audiobook floor loud enough | | |

Device 1 listening notes (run 2). In this library `auto` resolves to the −26 floor, because P10
(−31.4) is below it.

- A 5.1 film at −22.2 LUFS: loud at 1.0, still decent at `auto`.
- A 1950s film at −38.8 LUFS: plays at 1.0 under `auto` (it is below target), and that was a
  sensible volume.
- A 5.1 film at −19.2 LUFS: `auto` set 0.455, which sounded sensible; 1.0 was noticeably louder.
- Unclear whether `auto` is loud enough in a noisy place (car, plane), though headphones are
  likely there. Asked for: a control in the player to step past the normalised level for the
  current film (plan M7).

### 4.5 Decision

Rule from plan §4.3: keep **B** unless `MediaCodec` audio decode is under ~8× realtime on the
weakest device **and** FFmpeg is clearly faster, or the project decides to normalise external
playback. The compatibility check stays on `MediaCodec` either way.

Provisional, from the Fire HD alone (device 2 not run yet):

- **Meter chosen:** B. B sampled is under 8× realtime on the Fire HD (median 7.8, then 6.0 with
  true peak), but C is not faster (median 8.1, then 3.5), so the rule keeps B. C's only gain is
  the 16 AC-3/DTS files, which play silent in-app and so can't be adjusted anyway. Sampled only:
  full mode is too slow on this device.
- **Verdicts match the player on the test set:** yes, except one: an audio track Media3 rates
  `exceeds-capabilities` (MP2) plays. M1 counts such audio tracks as playable.
- **Floors:** keep −26 for video (loud enough on the Fire HD speaker). −20 for audiobooks not
  tested yet. Add a per-playback volume override in the player (M7) for noisy places.
- **Passthrough:** not tested (no HDMI on the Fire HD).

Write the outcome into plan §4.3 and close open questions 2, 3, 5 and 7 (plan §14) where the
results answer them.
