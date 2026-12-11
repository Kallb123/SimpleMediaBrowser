/**
 * analysisLab: pure logic behind the Analysis lab screen (src/app/analysislab.tsx), the M0 feasibility
 * spike of docs/library-analysis-plan.md. Sampling windows, predicted-vs-observed comparison, the
 * report model, CSV export, desktop-reference agreement and summaries.
 *
 * No React, no store and no native calls: only *type* imports from the native module, so this file
 * loads (and is unit-tested) without it.
 */
import type {
    CheckSupportResult,
    DecodeTestResult,
    DeviceProfile,
    FormatSupport,
    LoudnessResult,
    LoudnessWindow,
    ProbeResult,
    ProbeTrack,
    TrackSupport,
} from '@modules/zibo-media-analysis';

// ─── Sampling windows (plan §6.3) ────────────────────────────────────────────

/**
 * `n` evenly spaced windows of `windowSeconds` between `from`·d and `to`·d; the first starts at
 * from·d and the last ends at to·d. Returns [] ("measure the full track") when the track is shorter
 * than n·windowSeconds or the duration is not a positive finite number.
 *
 * scripts/analysis-reference.mjs re-implements this exactly; keep the two in step.
 */
export function sampleWindows(durationSeconds: number, n = 12, windowSeconds = 15, from = 0.05, to = 0.95): LoudnessWindow[] {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return [];
    if (n < 1 || windowSeconds <= 0) return [];
    if (durationSeconds < n * windowSeconds) return [];
    const start = from * durationSeconds;
    const end = to * durationSeconds;
    const span = end - start - windowSeconds;
    if (span < 0) return [];
    const step = n > 1 ? span / (n - 1) : 0;
    const windows: LoudnessWindow[] = [];
    for (let i = 0; i < n; i++) {
        windows.push({ startSeconds: start + i * step, durationSeconds: windowSeconds });
    }
    return windows;
}

// ─── Probe helpers ───────────────────────────────────────────────────────────

const CUES_MIME = 'application/x-media3-cues';

function tracksOf(probe: ProbeResult | undefined | null, kind: ProbeTrack['kind']): ProbeTrack[] {
    return (probe?.tracks ?? []).filter(t => t.kind === kind);
}

function defaultOfKind(probe: ProbeResult | undefined | null, kind: ProbeTrack['kind']): number | undefined {
    const tracks = tracksOf(probe, kind);
    if (tracks.length === 0) return undefined;
    const def = tracks.find(t => t.isDefault);
    return def ? def.kindIndex : 0;
}

/** `kindIndex` of the first default audio track, else 0, else undefined when there is no audio. */
export function defaultAudioTrack(probe: ProbeResult | undefined | null): number | undefined {
    return defaultOfKind(probe, 'audio');
}

/** `kindIndex` of the first default video track, else 0, else undefined when there is no video. */
export function defaultVideoTrack(probe: ProbeResult | undefined | null): number | undefined {
    return defaultOfKind(probe, 'video');
}

// ─── Playability (M1) ────────────────────────────────────────────────────────

/**
 * Whether the in-app player will play a track Media3 rated `support`. 'handled' always plays.
 * ExoPlayer's track selector also plays an 'exceeds-capabilities' track when nothing better is
 * there, and on the M0 Fire HD runs that worked for audio (an MP2 track in a DVB recording) but
 * not for video (a 10-bit HEVC track failed in the decoder, an AV1 track decoded at 0.2× realtime).
 * So it counts as playable for audio only. Everything else ('unsupported-*') never plays.
 */
export function isTrackPlayable(kind: ProbeTrack['kind'], support: FormatSupport): boolean {
    if (support === 'handled') return true;
    return kind === 'audio' && support === 'exceeds-capabilities';
}

/**
 * `kindIndex` of the track of `kind` the player will try: a 'handled' track before an
 * 'exceeds-capabilities' one (ExoPlayer ranks "within renderer capabilities" first), then the
 * file's default, then file order. Tracks with no verdict count as 'handled'. Undefined when the
 * file has no such track or none the player would try. Language preferences are not modelled.
 */
export function selectedTrack(
    probe: ProbeResult | undefined | null,
    verdicts: readonly TrackSupport[] | undefined | null,
    kind: 'audio' | 'video',
): number | undefined {
    const byIndex = new Map<number, TrackSupport>();
    for (const v of verdicts ?? []) byIndex.set(v.index, v);
    const rank = (t: ProbeTrack): number => {
        const support = byIndex.get(t.index)?.support ?? 'handled';
        return support === 'handled' ? 2 : support === 'exceeds-capabilities' ? 1 : 0;
    };
    let best: ProbeTrack | undefined;
    for (const t of tracksOf(probe, kind)) {
        const r = rank(t);
        if (r === 0) continue;
        if (!best || r > rank(best) || (r === rank(best) && t.isDefault && !best.isDefault)) best = t;
    }
    return best?.kindIndex;
}

/** Media3 turns text subtitle formats into 'application/x-media3-cues' and keeps the original MIME in `codecs`. */
export function subtitleFormat(track: ProbeTrack): string {
    if (track.mimeType === CUES_MIME && track.codecs) return track.codecs;
    return track.mimeType;
}

function isSsa(track: ProbeTrack): boolean {
    const fmt = subtitleFormat(track).toLowerCase();
    return fmt === 'text/x-ssa' || fmt.includes('ssa') || (track.codecs ?? '').toLowerCase().includes('ssa');
}

function isHdrTrack(track: ProbeTrack): boolean {
    return track.colorTransfer === 'pq' || track.colorTransfer === 'hlg' || track.mimeType === 'video/dolby-vision';
}

// ─── Predicted outcome (plan §5.2) ───────────────────────────────────────────

export type IssueCode =
    | 'unreadable'
    | 'unsupported-container'
    | 'no-video-decoder'
    | 'no-audio-decoder'
    | 'decode-failed'
    | 'preferred-audio-unsupported'
    | 'subtitles-unsupported'
    | 'may-stutter'
    | 'subtitles-basic-styling'
    | 'no-subtitles';

export type IssueSeverity = 'error' | 'warning' | 'info';

export const ISSUE_SEVERITY: Record<IssueCode, IssueSeverity> = {
    unreadable: 'error',
    'unsupported-container': 'error',
    'no-video-decoder': 'error',
    'no-audio-decoder': 'error',
    'decode-failed': 'error',
    'preferred-audio-unsupported': 'warning',
    'subtitles-unsupported': 'warning',
    'may-stutter': 'warning',
    'subtitles-basic-styling': 'info',
    'no-subtitles': 'info',
};

/** Worst severity among the issue codes, or null when there are none. Unknown codes count as info. */
export function worstSeverity(issues: readonly string[]): IssueSeverity | null {
    let worst: IssueSeverity | null = null;
    const rank: Record<IssueSeverity, number> = { info: 1, warning: 2, error: 3 };
    for (const code of issues) {
        const sev = ISSUE_SEVERITY[code as IssueCode] ?? 'info';
        if (worst === null || rank[sev] > rank[worst]) worst = sev;
    }
    return worst;
}

/** Decode must run at least this many content-seconds per wall-second, or `may-stutter` is raised. */
export const MIN_REALTIME_FACTOR = 1.2;

export interface PredictedOutcome {
    opens: boolean;
    video: 'plays' | 'black-screen' | 'none';
    audio: 'plays' | 'silent' | 'none';
    defaultAudioPlays: boolean | 'n/a';
    subtitles: 'shown' | 'unsupported' | 'none';
    hdr: boolean;
    issues: string[];
}

/**
 * What the in-app player should do with this file, from the probe, the live Media3 verdicts and
 * (when it ran) the decode test. Without `support` no decoder issues are derived: tracks are assumed
 * playable. Audio-only files (audiobooks) only get unreadable / unsupported-container /
 * no-audio-decoder / decode-failed.
 */
export function predictOutcome(
    probe: ProbeResult,
    support?: CheckSupportResult | null,
    decodeTest?: DecodeTestResult | null,
): PredictedOutcome {
    const issues: string[] = [];
    const out: PredictedOutcome = {
        opens: false,
        video: 'none',
        audio: 'none',
        defaultAudioPlays: 'n/a',
        subtitles: 'none',
        hdr: false,
        issues,
    };

    if (!probe.ok) {
        issues.push(probe.error === 'unsupported-container' ? 'unsupported-container' : 'unreadable');
        return out;
    }
    if (probe.tracks.length === 0) {
        issues.push('unsupported-container');
        return out;
    }
    out.opens = true;

    const verdicts = new Map<number, TrackSupport>();
    for (const v of support?.live ?? []) verdicts.set(v.index, v);
    // Unknown verdict (no support result, or the track is missing from it) counts as playable.
    const playable = (t: ProbeTrack): boolean => {
        const v = verdicts.get(t.index);
        return v ? isTrackPlayable(t.kind, v.support) : true;
    };
    // The decode test ran on the selected tracks (see the lab). A reclaimed codec or a test that
    // ran out of time says nothing about the file.
    const failed = (d: { ok: boolean; inconclusive?: boolean; reclaimed?: boolean } | undefined): boolean =>
        !!d && !d.ok && !d.inconclusive && !d.reclaimed;

    const video = tracksOf(probe, 'video');
    const audio = tracksOf(probe, 'audio');
    const subs = tracksOf(probe, 'subtitle');
    const isVideoFile = video.length > 0;

    out.hdr = video.some(isHdrTrack);

    let decodeFailed = false;

    if (isVideoFile) {
        out.video = video.some(playable) ? 'plays' : 'black-screen';
        if (out.video === 'black-screen') issues.push('no-video-decoder');
        if (failed(decodeTest?.video)) {
            decodeFailed = true;
            out.video = 'black-screen';
        }
    }

    if (audio.length > 0) {
        out.audio = audio.some(playable) ? 'plays' : 'silent';
        if (out.audio === 'silent') issues.push('no-audio-decoder');
        const defIdx = defaultAudioTrack(probe);
        const defTrack = audio.find(t => t.kindIndex === defIdx) ?? audio[0];
        const selIdx = selectedTrack(probe, support?.live, 'audio');
        const selTrack = audio.find(t => t.kindIndex === selIdx);
        let defPlays = playable(defTrack);
        const da = decodeTest?.audio;
        if (selTrack && da && (failed(da) || (da.ok && da.allZero))) {
            // The track the player picks failed on real samples, so nothing is audible.
            decodeFailed = true;
            out.audio = 'silent';
            if (selTrack === defTrack) defPlays = false;
        }
        out.defaultAudioPlays = defPlays;
        if (isVideoFile && out.audio === 'plays' && selTrack && selTrack !== defTrack) issues.push('preferred-audio-unsupported');
    }

    if (decodeFailed) issues.push('decode-failed');

    if (isVideoFile) {
        if (subs.length > 0) {
            out.subtitles = subs.some(playable) ? 'shown' : 'unsupported';
            if (out.subtitles === 'unsupported') issues.push('subtitles-unsupported');
            else if (subs.every(isSsa)) issues.push('subtitles-basic-styling');
        } else {
            issues.push('no-subtitles');
        }
        const dv = decodeTest?.video;
        if (dv && dv.ok && dv.realtimeFactor < MIN_REALTIME_FACTOR) issues.push('may-stutter');
    }

    return out;
}

// ─── Player cross-check (expo-video as ground truth) ─────────────────────────

export interface PlayerObservation {
    loaded: boolean;
    error?: string;
    timedOut?: boolean;
    videoTracks: { mimeType?: string; isSupported?: boolean }[];
    audioTrackCount: number;
    subtitleTrackCount: number;
    durationSeconds?: number;
    /**
     * After loading, the cross-check plays the file muted for a moment: a file can load (tracks
     * listed) and still fail once the decoders start. True once playback advanced, false when it
     * didn't within the wait; undefined when not tried (load failed, or an older report).
     */
    played?: boolean;
    /** The player's error once playback started, if any. */
    playbackError?: string;
}

export const DURATION_TOLERANCE_S = 2;

/** Concrete disagreements between the probe + live verdicts and what expo-video reported. */
export function comparePlayer(
    probe: ProbeResult,
    support: CheckSupportResult | null | undefined,
    obs: PlayerObservation,
): string[] {
    const out: string[] = [];
    const probeOpens = probe.ok && probe.tracks.length > 0;
    if (probeOpens && !obs.loaded) {
        out.push(`probe opened the file but the player failed to load it (${obs.error ?? (obs.timedOut ? 'timed out' : 'no error')})`);
    } else if (!probeOpens && obs.loaded) {
        out.push(`probe could not open the file (${probe.error ?? 'no tracks'}) but the player loaded it`);
    }
    if (!probeOpens || !obs.loaded) return out;

    if (obs.playbackError) {
        out.push(`player loaded the file but playback failed (${obs.playbackError})`);
    } else if (obs.played === false) {
        out.push('player loaded the file but playback did not start');
    }

    const video = tracksOf(probe, 'video');
    const audio = tracksOf(probe, 'audio');
    const subs = tracksOf(probe, 'subtitle');

    if (video.length !== obs.videoTracks.length) {
        out.push(`video track count: probe ${video.length}, player ${obs.videoTracks.length}`);
    }
    const n = Math.min(video.length, obs.videoTracks.length);
    for (let i = 0; i < n; i++) {
        const verdict = support?.live.find(v => v.index === video[i].index);
        const playerSupported = obs.videoTracks[i].isSupported;
        if (verdict && playerSupported !== undefined && verdict.supported !== playerSupported) {
            out.push(`video track ${i}: live verdict ${verdict.support} (supported=${verdict.supported}) but player isSupported=${playerSupported}`);
        }
    }
    if (audio.length !== obs.audioTrackCount) {
        out.push(`audio track count: probe ${audio.length}, player ${obs.audioTrackCount}`);
    }
    if (subs.length !== obs.subtitleTrackCount) {
        out.push(`subtitle track count: probe ${subs.length}, player ${obs.subtitleTrackCount}`);
    }
    if (
        probe.durationSeconds !== undefined && obs.durationSeconds !== undefined &&
        Number.isFinite(probe.durationSeconds) && Number.isFinite(obs.durationSeconds) &&
        Math.abs(probe.durationSeconds - obs.durationSeconds) > DURATION_TOLERANCE_S
    ) {
        out.push(`duration: probe ${probe.durationSeconds.toFixed(1)} s, player ${obs.durationSeconds.toFixed(1)} s`);
    }
    return out;
}

/** Tracks where verdicts from the real Formats and from Formats rebuilt from stored facts disagree. */
export function compareLiveVsFacts(support: CheckSupportResult | null | undefined): string[] {
    if (!support) return [];
    const out: string[] = [];
    const facts = new Map<number, TrackSupport>();
    for (const f of support.fromFacts) facts.set(f.index, f);
    for (const live of support.live) {
        const f = facts.get(live.index);
        if (!f) {
            out.push(`track ${live.index}: live verdict ${live.support} but no verdict from facts`);
        } else if (f.support !== live.support || f.supported !== live.supported) {
            out.push(`track ${live.index}: live ${live.support} vs facts ${f.support}`);
        }
    }
    const liveIdx = new Set(support.live.map(v => v.index));
    for (const f of support.fromFacts) {
        if (!liveIdx.has(f.index)) out.push(`track ${f.index}: verdict from facts (${f.support}) but no live verdict`);
    }
    return out;
}

// ─── Manual ground truth ─────────────────────────────────────────────────────

export type ManualObservation =
    | 'not-tested'
    | 'played-fine'
    | 'black-screen'
    | 'silent'
    | 'no-subtitles'
    | 'failed-to-open'
    | 'stutters'
    | 'wrong-colours';

export const MANUAL_OBSERVATION_LABELS: Record<ManualObservation, string> = {
    'not-tested': 'Not tested',
    'played-fine': 'Played fine',
    'black-screen': 'Black screen (sound only)',
    silent: 'Silent (picture only)',
    'no-subtitles': 'Subtitles did not show',
    'failed-to-open': 'Failed to open',
    stutters: 'Stutters / drops frames',
    'wrong-colours': 'Wrong / washed-out colours',
};

/** A sentence describing how the prediction disagrees with what the user saw; null if it agrees or wasn't tested. */
export function compareManual(predicted: PredictedOutcome, manual: ManualObservation): string | null {
    switch (manual) {
        case 'not-tested':
            return null;
        case 'played-fine': {
            const problems: string[] = [];
            if (!predicted.opens) problems.push('would not open');
            if (predicted.video === 'black-screen') problems.push('video would be black');
            if (predicted.audio === 'silent') problems.push('audio would be silent');
            else if (predicted.defaultAudioPlays === false) problems.push('default audio would not play');
            if (predicted.issues.includes('decode-failed')) problems.push('decode would fail');
            return problems.length ? `played fine, but predicted: ${problems.join(', ')}` : null;
        }
        case 'black-screen':
            return predicted.video === 'black-screen' ? null : `black screen observed, predicted video ${predicted.video}`;
        case 'silent':
            return predicted.audio === 'silent' || predicted.defaultAudioPlays === false
                ? null
                : `silence observed, predicted audio ${predicted.audio}`;
        case 'no-subtitles':
            return predicted.subtitles === 'unsupported' || predicted.subtitles === 'none'
                ? null
                : 'missing subtitles observed, predicted they would be shown';
        case 'failed-to-open':
            return predicted.opens ? 'failed to open, predicted it would open' : null;
        case 'stutters':
            return predicted.issues.includes('may-stutter') ? null : 'stutter observed, predicted smooth playback';
        case 'wrong-colours':
            return predicted.hdr ? null : 'wrong colours observed, predicted SDR content';
    }
}

// ─── Loudness agreement and volume test ──────────────────────────────────────

export const FULL_TOLERANCE_LU = 0.3;
export const SAMPLED_TOLERANCE_LU = 1.0;

export function loudnessAgreement(
    a: number | null | undefined,
    b: number | null | undefined,
    tolerance: number,
): { delta: number | null; within: boolean | null } {
    if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) {
        return { delta: null, within: null };
    }
    const delta = a - b;
    return { delta, within: Math.abs(delta) <= tolerance };
}

export const FLOOR_VIDEO_LUFS = -26;
export const FLOOR_AUDIOBOOK_LUFS = -20;

/** Linear player volume for a gain in dB, clamped to [0, 1] (players cannot boost). */
export function gainToVolume(gainDb: number): number {
    if (Number.isNaN(gainDb)) return 1;
    return Math.min(1, Math.max(0, Math.pow(10, gainDb / 20)));
}

/** Below this many measured items, `auto` uses the fixed standard target instead of P10 (plan §7.2). */
export const AUTO_TARGET_MIN_ITEMS = 8;
/** EBU R128 programme loudness, the `standard` target and the fallback for small libraries. */
export const STANDARD_TARGET_LUFS = -23;

export interface AutoTarget {
    targetLufs: number;
    /** How it was chosen: P10 of the measurements, the floor (P10 was below it), or the standard fallback. */
    basis: 'p10' | 'floor' | 'standard';
    /** P10 of the measurements; null when there were none. */
    p10: number | null;
    /** Finite measurements it was computed from. */
    count: number;
}

/**
 * The plan's `auto` target (§7.2): `max(P10, floorLufs)` over one group's measurements (video or
 * audiobooks), or the standard −23 LUFS when fewer than AUTO_TARGET_MIN_ITEMS are measured.
 */
export function autoTarget(measurements: readonly (number | null | undefined)[], floorLufs: number): AutoTarget {
    const count = finiteSorted(measurements).length;
    const p10 = percentile(measurements, 10);
    if (count < AUTO_TARGET_MIN_ITEMS || p10 === null) {
        return { targetLufs: STANDARD_TARGET_LUFS, basis: 'standard', p10, count };
    }
    return p10 >= floorLufs
        ? { targetLufs: p10, basis: 'p10', p10, count }
        : { targetLufs: floorLufs, basis: 'floor', p10, count };
}

/** Volume that brings an item measured at `measuredLufs` down to `floorLufs`; 1 when it is already quieter. */
export function floorVolume(measuredLufs: number, floorLufs: number): number {
    if (!Number.isFinite(measuredLufs) || !Number.isFinite(floorLufs)) return 1;
    return gainToVolume(floorLufs - measuredLufs);
}

export interface VolumeSample {
    /** Seconds since the test started. */
    t: number;
    volume: number;
    playing: boolean;
    note?: string;
}

export interface VolumeTestLog {
    filename: string;
    kind: 'video' | 'audio';
    requestedVolume: number;
    startedAt: string;
    samples: VolumeSample[];
    notes: string[];
}

/** Appends a sample only when volume or playing differs from the previous one. Returns whether it was recorded. */
export function appendVolumeSample(log: VolumeTestLog, sample: VolumeSample): boolean {
    const last = log.samples[log.samples.length - 1];
    if (last && last.volume === sample.volume && last.playing === sample.playing) return false;
    log.samples.push(sample);
    return true;
}

/** Records a user note as both a log note and a timestamped sample entry carrying the last readback. */
export function addVolumeNote(log: VolumeTestLog, t: number, note: string): void {
    const text = note.trim();
    if (!text) return;
    log.notes.push(`${t.toFixed(1)} s: ${text}`);
    const last = log.samples[log.samples.length - 1];
    log.samples.push({ t, volume: last?.volume ?? log.requestedVolume, playing: last?.playing ?? false, note: text });
}

// ─── Desktop reference (scripts/analysis-reference.mjs) ──────────────────────

export interface ReferenceStream {
    index: number;
    codec_type: string;
    codec_name: string | null;
    profile: string | null;
    channels: number | null;
    sample_rate: number | null;
    width: number | null;
    height: number | null;
    r_frame_rate: string | null;
    color_transfer: string | null;
    language: string | null;
    default: boolean;
}

export interface ReferenceFile {
    durationSeconds: number | null;
    /** Ordinal among audio streams of the stream that was measured (default-disposition, else first). */
    audioOrdinal: number | null;
    integratedLufs: number | null;
    loudnessRangeLu: number | null;
    truePeakDbtp: number | null;
    /** Same sampling windows as sampleWindows(); equals integratedLufs when there are no windows. */
    sampledIntegratedLufs: number | null;
    windows: LoudnessWindow[];
    ffprobe: { format_name: string | null; duration: number | null; streams: ReferenceStream[] };
}

export interface DesktopReference {
    schemaVersion: 1;
    generatedAt?: string;
    ffmpegVersion?: string;
    files: Record<string, ReferenceFile>;
}

function isObj(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function numOrNull(obj: Record<string, unknown>, key: string, where: string): number | null {
    const v = obj[key];
    if (v === null || v === undefined) return null;
    if (typeof v !== 'number' || Number.isNaN(v)) throw new Error(`${where}: "${key}" must be a number or null`);
    return Number.isFinite(v) ? v : null;
}

/** Validates the JSON written by scripts/analysis-reference.mjs. Throws a readable Error. */
export function parseReference(json: unknown): DesktopReference {
    if (!isObj(json)) throw new Error('Reference file is not a JSON object');
    if (json.schemaVersion !== 1) {
        throw new Error(`Unsupported reference schemaVersion ${String(json.schemaVersion)} (expected 1)`);
    }
    if (!isObj(json.files)) throw new Error('Reference file has no "files" object');
    const files: Record<string, ReferenceFile> = {};
    for (const [name, raw] of Object.entries(json.files)) {
        const where = `files["${name}"]`;
        if (!isObj(raw)) throw new Error(`${where} is not an object`);
        const windowsRaw = raw.windows ?? [];
        if (!Array.isArray(windowsRaw)) throw new Error(`${where}: "windows" must be an array`);
        const windows: LoudnessWindow[] = windowsRaw.map((w, i) => {
            if (!isObj(w) || typeof w.startSeconds !== 'number' || typeof w.durationSeconds !== 'number') {
                throw new Error(`${where}: windows[${i}] needs numeric startSeconds and durationSeconds`);
            }
            return { startSeconds: w.startSeconds, durationSeconds: w.durationSeconds };
        });
        const ff = raw.ffprobe;
        let ffprobe: ReferenceFile['ffprobe'] = { format_name: null, duration: null, streams: [] };
        if (ff !== undefined && ff !== null) {
            if (!isObj(ff)) throw new Error(`${where}: "ffprobe" must be an object`);
            if (ff.streams !== undefined && !Array.isArray(ff.streams)) throw new Error(`${where}: "ffprobe.streams" must be an array`);
            ffprobe = {
                format_name: typeof ff.format_name === 'string' ? ff.format_name : null,
                duration: typeof ff.duration === 'number' ? ff.duration : null,
                streams: (ff.streams ?? []) as ReferenceStream[],
            };
        }
        files[name] = {
            durationSeconds: numOrNull(raw, 'durationSeconds', where),
            audioOrdinal: numOrNull(raw, 'audioOrdinal', where),
            integratedLufs: numOrNull(raw, 'integratedLufs', where),
            loudnessRangeLu: numOrNull(raw, 'loudnessRangeLu', where),
            truePeakDbtp: numOrNull(raw, 'truePeakDbtp', where),
            sampledIntegratedLufs: numOrNull(raw, 'sampledIntegratedLufs', where),
            windows,
            ffprobe,
        };
    }
    return {
        schemaVersion: 1,
        generatedAt: typeof json.generatedAt === 'string' ? json.generatedAt : undefined,
        ffmpegVersion: typeof json.ffmpegVersion === 'string' ? json.ffmpegVersion : undefined,
        files,
    };
}

/** The reference entry for a file name (matched exactly), or undefined. */
export function referenceFor(ref: DesktopReference | null | undefined, filename: string): ReferenceFile | undefined {
    if (!ref || !Object.prototype.hasOwnProperty.call(ref.files, filename)) return undefined;
    return ref.files[filename];
}

// ─── Report model ────────────────────────────────────────────────────────────

export type MeterSlot = 'ebur128Sampled' | 'ebur128Full' | 'ffmpegSampled' | 'ffmpegFull';
export const METER_SLOTS: readonly MeterSlot[] = ['ebur128Sampled', 'ebur128Full', 'ffmpegSampled', 'ffmpegFull'];

export interface LabFileResult {
    folderLabel: string;
    filename: string;
    uri: string;
    sizeBytes?: number;
    probe?: ProbeResult;
    support?: CheckSupportResult;
    decodeTest?: DecodeTestResult;
    loudness: Partial<Record<MeterSlot, LoudnessResult>>;
    player?: PlayerObservation;
    manual: ManualObservation;
    predicted?: PredictedOutcome;
    errors: string[];
}

export interface LabReport {
    schemaVersion: 1;
    createdAt: string;
    appVersion: string;
    device: DeviceProfile | null;
    files: LabFileResult[];
    volumeTests: VolumeTestLog[];
    reference?: { generatedAt?: string; fileCount: number };
}

// ─── Statistics ──────────────────────────────────────────────────────────────

function finiteSorted(values: readonly (number | null | undefined)[]): number[] {
    return values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
}

/** Percentile (0..100) by linear interpolation between closest ranks; null for no finite values. */
export function percentile(values: readonly (number | null | undefined)[], p: number): number | null {
    const v = finiteSorted(values);
    if (v.length === 0) return null;
    const clamped = Math.min(100, Math.max(0, p));
    const pos = (clamped / 100) * (v.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

export function median(values: readonly (number | null | undefined)[]): number | null {
    return percentile(values, 50);
}

// ─── Summary ─────────────────────────────────────────────────────────────────

export interface AgreementStats {
    compared: number;
    maxAbsDelta: number | null;
    withinTolerance: number;
    tolerance: number;
}

export interface MeterStats {
    runs: number;
    ok: number;
    failures: number;
    realtimeMin: number | null;
    realtimeMedian: number | null;
}

export interface ReportSummary {
    fileCount: number;
    probeMsByFolder: Record<string, { count: number; median: number | null; p90: number | null; max: number | null }>;
    issueCounts: Record<string, number>;
    playerMismatches: { filename: string; mismatches: string[] }[];
    manualMismatches: { filename: string; mismatch: string }[];
    liveVsFactsMismatches: { filename: string; mismatches: string[] }[];
    meters: Record<MeterSlot, MeterStats>;
    ebur128VsFfmpeg: { sampled: AgreementStats; full: AgreementStats };
    /** Keyed by meter slot (like for like), plus `<meter>SampledVsRefFull` (does sampling estimate the full value). */
    vsReference: Record<string, AgreementStats>;
    errorCount: number;
}

function tolFor(slot: MeterSlot): number {
    return slot.endsWith('Sampled') ? SAMPLED_TOLERANCE_LU : FULL_TOLERANCE_LU;
}

function agreementStats(pairs: [number | null | undefined, number | null | undefined][], tolerance: number): AgreementStats {
    let compared = 0;
    let within = 0;
    let maxAbs: number | null = null;
    for (const [a, b] of pairs) {
        const r = loudnessAgreement(a, b, tolerance);
        if (r.delta === null) continue;
        compared++;
        if (r.within) within++;
        const abs = Math.abs(r.delta);
        if (maxAbs === null || abs > maxAbs) maxAbs = abs;
    }
    return { compared, maxAbsDelta: maxAbs, withinTolerance: within, tolerance };
}

function lufsOf(file: LabFileResult, slot: MeterSlot): number | null {
    const r = file.loudness[slot];
    return r && r.ok ? r.integratedLufs : null;
}

/** Predicted outcome stored on the file, or computed from its probe/support/decode results. */
export function predictedFor(file: LabFileResult): PredictedOutcome | undefined {
    if (file.predicted) return file.predicted;
    return file.probe ? predictOutcome(file.probe, file.support, file.decodeTest) : undefined;
}

export function summarizeReport(report: LabReport, reference?: DesktopReference | null): ReportSummary {
    const byFolder = new Map<string, number[]>();
    const issueCounts: Record<string, number> = {};
    const playerMismatches: ReportSummary['playerMismatches'] = [];
    const manualMismatches: ReportSummary['manualMismatches'] = [];
    const liveVsFacts: ReportSummary['liveVsFactsMismatches'] = [];
    let errorCount = 0;

    for (const f of report.files) {
        errorCount += f.errors.length;
        if (f.probe) {
            const list = byFolder.get(f.folderLabel) ?? [];
            list.push(f.probe.wallMs);
            byFolder.set(f.folderLabel, list);
        }
        const predicted = predictedFor(f);
        if (predicted) {
            for (const code of predicted.issues) issueCounts[code] = (issueCounts[code] ?? 0) + 1;
            const m = compareManual(predicted, f.manual);
            if (m) manualMismatches.push({ filename: f.filename, mismatch: m });
        }
        if (f.probe && f.player) {
            const mm = comparePlayer(f.probe, f.support, f.player);
            if (mm.length) playerMismatches.push({ filename: f.filename, mismatches: mm });
        }
        const lf = compareLiveVsFacts(f.support);
        if (lf.length) liveVsFacts.push({ filename: f.filename, mismatches: lf });
    }

    const probeMsByFolder: ReportSummary['probeMsByFolder'] = {};
    for (const [label, ms] of byFolder) {
        probeMsByFolder[label] = { count: ms.length, median: median(ms), p90: percentile(ms, 90), max: percentile(ms, 100) };
    }

    const meters = {} as Record<MeterSlot, MeterStats>;
    for (const slot of METER_SLOTS) {
        const results = report.files.map(f => f.loudness[slot]).filter((r): r is LoudnessResult => !!r);
        const ok = results.filter(r => r.ok);
        const rtf = ok.map(r => r.realtimeFactor);
        meters[slot] = {
            runs: results.length,
            ok: ok.length,
            failures: results.length - ok.length,
            realtimeMin: percentile(rtf, 0),
            realtimeMedian: median(rtf),
        };
    }

    const ebur128VsFfmpeg = {
        sampled: agreementStats(report.files.map(f => [lufsOf(f, 'ebur128Sampled'), lufsOf(f, 'ffmpegSampled')]), SAMPLED_TOLERANCE_LU),
        full: agreementStats(report.files.map(f => [lufsOf(f, 'ebur128Full'), lufsOf(f, 'ffmpegFull')]), FULL_TOLERANCE_LU),
    };

    const vsReference: Record<string, AgreementStats> = {};
    if (reference) {
        for (const slot of METER_SLOTS) {
            vsReference[slot] = agreementStats(
                report.files.map(f => {
                    const ref = referenceFor(reference, f.filename);
                    const refVal = slot.endsWith('Sampled') ? ref?.sampledIntegratedLufs : ref?.integratedLufs;
                    return [lufsOf(f, slot), refVal];
                }),
                tolFor(slot),
            );
        }
        for (const meter of ['ebur128', 'ffmpeg'] as const) {
            vsReference[`${meter}SampledVsRefFull`] = agreementStats(
                report.files.map(f => [lufsOf(f, `${meter}Sampled` as MeterSlot), referenceFor(reference, f.filename)?.integratedLufs]),
                SAMPLED_TOLERANCE_LU,
            );
        }
    }

    return {
        fileCount: report.files.length,
        probeMsByFolder,
        issueCounts,
        playerMismatches,
        manualMismatches,
        liveVsFactsMismatches: liveVsFacts,
        meters,
        ebur128VsFfmpeg,
        vsReference,
        errorCount,
    };
}

// ─── CSV ─────────────────────────────────────────────────────────────────────

/** RFC 4180 field quoting: quote when it holds a comma, quote, CR or LF; double embedded quotes. */
export function csvField(value: string | number | boolean | null | undefined): string {
    if (value === null || value === undefined) return '';
    const s = String(value);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function fmt(n: number | null | undefined, digits: number): string {
    return typeof n === 'number' && Number.isFinite(n) ? n.toFixed(digits) : '';
}

function stripMimePrefix(mime: string): string {
    return mime.replace(/^(video|audio|text|application)\//, '');
}

export function videoCodecsLabel(probe: ProbeResult | undefined): string {
    return tracksOf(probe, 'video').map(t => stripMimePrefix(t.mimeType)).join(';');
}

export function audioCodecsLabel(probe: ProbeResult | undefined): string {
    return tracksOf(probe, 'audio')
        .map(t => `${stripMimePrefix(t.mimeType)}${t.channels ? `(${t.channels}ch)` : ''}`)
        .join(';');
}

export function subtitleFormatsLabel(probe: ProbeResult | undefined): string {
    return tracksOf(probe, 'subtitle').map(t => stripMimePrefix(subtitleFormat(t))).join(';');
}

/** The live Media3 verdict per track, e.g. `v0:exceeds-capabilities;a0:unsupported-subtype;s0:handled`. */
export function trackSupportLabel(probe: ProbeResult | undefined, support: CheckSupportResult | null | undefined): string {
    if (!probe || !support) return '';
    const letter: Record<ProbeTrack['kind'], string> = { video: 'v', audio: 'a', subtitle: 's', other: 'o' };
    return support.live
        .map(v => {
            const t = probe.tracks.find(pt => pt.index === v.index);
            return t ? `${letter[t.kind]}${t.kindIndex}:${v.support}` : `#${v.index}:${v.support}`;
        })
        .join(';');
}

export function reportToCsv(report: LabReport, reference?: DesktopReference | null): string {
    const header = [
        'folder', 'filename', 'container', 'duration_s', 'video_codecs', 'audio_codecs', 'subtitle_formats', 'track_support', 'probe_ms',
        'predicted_issues', 'player_mismatches', 'facts_mismatches', 'manual', 'manual_mismatch',
        'decode_audio_ok', 'decode_audio_rtf', 'decode_audio_error', 'decode_video_ok', 'decode_video_rtf', 'decode_video_error',
    ];
    for (const slot of METER_SLOTS) header.push(`${slot}_lufs`, `${slot}_rtf`, `${slot}_wall_ms`, `${slot}_meter_ms`, `${slot}_extract_ms`);
    header.push('ref_full_lufs', 'ref_sampled_lufs');
    for (const slot of METER_SLOTS) header.push(`${slot}_vs_ref_delta`);
    header.push('ebur128_vs_ffmpeg_sampled_delta', 'ebur128_vs_ffmpeg_full_delta');

    const lines = [header.map(csvField).join(',')];
    for (const f of report.files) {
        const predicted = predictedFor(f);
        const playerMm = f.probe && f.player ? comparePlayer(f.probe, f.support, f.player) : [];
        const ref = referenceFor(reference, f.filename);
        const row: (string | number | boolean | null | undefined)[] = [
            f.folderLabel,
            f.filename,
            f.probe?.container ?? '',
            fmt(f.probe?.durationSeconds, 1),
            videoCodecsLabel(f.probe),
            audioCodecsLabel(f.probe),
            subtitleFormatsLabel(f.probe),
            trackSupportLabel(f.probe, f.support),
            f.probe ? Math.round(f.probe.wallMs) : '',
            (predicted?.issues ?? []).join(';'),
            playerMm.join('; '),
            compareLiveVsFacts(f.support).join('; '),
            f.manual,
            predicted ? compareManual(predicted, f.manual) ?? '' : '',
            f.decodeTest?.audio ? (f.decodeTest.audio.reclaimed ? 'reclaimed' : f.decodeTest.audio.ok && !f.decodeTest.audio.allZero) : '',
            fmt(f.decodeTest?.audio?.realtimeFactor, 1),
            f.decodeTest?.audio?.errorMessage ?? (f.decodeTest?.audio?.allZero ? 'all samples zero' : ''),
            f.decodeTest?.video
                ? (f.decodeTest.video.reclaimed ? 'reclaimed' : f.decodeTest.video.inconclusive ? 'inconclusive' : f.decodeTest.video.ok)
                : '',
            fmt(f.decodeTest?.video?.realtimeFactor, 1),
            f.decodeTest?.video?.errorMessage ?? '',
        ];
        for (const slot of METER_SLOTS) {
            const r = f.loudness[slot];
            row.push(
                r ? (r.ok ? fmt(r.integratedLufs, 2) : `error: ${r.errorMessage ?? 'failed'}`) : '',
                r?.ok ? fmt(r.realtimeFactor, 1) : '',
                r ? Math.round(r.wallMs) : '',
                r?.meterMs !== undefined ? Math.round(r.meterMs) : '',
                r?.extractMs !== undefined ? Math.round(r.extractMs) : '',
            );
        }
        row.push(fmt(ref?.integratedLufs, 2), fmt(ref?.sampledIntegratedLufs, 2));
        for (const slot of METER_SLOTS) {
            const refVal = slot.endsWith('Sampled') ? ref?.sampledIntegratedLufs : ref?.integratedLufs;
            row.push(fmt(loudnessAgreement(lufsOf(f, slot), refVal, tolFor(slot)).delta, 2));
        }
        row.push(
            fmt(loudnessAgreement(lufsOf(f, 'ebur128Sampled'), lufsOf(f, 'ffmpegSampled'), SAMPLED_TOLERANCE_LU).delta, 2),
            fmt(loudnessAgreement(lufsOf(f, 'ebur128Full'), lufsOf(f, 'ffmpegFull'), FULL_TOLERANCE_LU).delta, 2),
        );
        lines.push(row.map(csvField).join(','));
    }
    return lines.join('\r\n') + '\r\n';
}
