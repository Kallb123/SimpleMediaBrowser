/**
 * libraryAnalysis: the stored data model of library analysis (docs/library-analysis-plan.md §9, M2)
 * and the pure helpers around it. No store, no native calls: type imports only (plus the pure
 * `audioPartFiles`), so the reducer can use it and Jest can load it without the native module.
 *
 * Three layers, so the expensive part is done once (plan §5.1):
 * - **facts** (`IMediaProbe`, per file): what `probe` found. Device-independent: exported, imported,
 *   kept across rescans while the file is in the library.
 * - **verdicts** (`IPlaybackCheck`, per file): `checkSupport` / `decodeTest` on *this* device,
 *   tagged with its `deviceProfile`. Never exported; dropped when the profile changes.
 * - **loudness** (`ILoudnessEntry`, per playable item): unused until M5.
 *
 * Sidecar subtitle files are a scan fact, so they live on the scanned object
 * (`IMediaObject.sidecarSubtitles`), not here.
 */
import type { ColorTransfer, FileStat, FormatSupport, ProbeResult, TrackKind } from '@modules/zibo-media-analysis';
import { audioPartFiles } from '@/scripts/libraryUtils';
import type { IMediaObject } from '@/scripts/libraryUtils';
import type { IMediaAudiobook, IMediaLibrary } from '@/store/libraryReducer';
import type { IPersonalVideo } from '@/scripts/personalLibrary';

/** One track as stored: every field `checkSupport` rebuilds a Media3 `Format` from (`TrackFacts.fromFacts`). */
export interface IProbeTrack {
    /** Position across the whole file (group-major, as Media3 lists them). */
    index: number;
    kind: TrackKind;
    /** Position among tracks of the same kind; what `decodeTest` and `measureLoudness` take. */
    kindIndex: number;
    mimeType: string;
    containerMimeType?: string;
    codecs?: string;
    language?: string;
    label?: string;
    isDefault: boolean;
    isForced: boolean;
    width?: number;
    height?: number;
    frameRate?: number;
    colorTransfer?: ColorTransfer;
    channels?: number;
    sampleRate?: number;
    bitrate?: number;
}

/** Device-independent facts about one file. `probes[parsedPath]`. */
export interface IMediaProbe {
    /** {@link fingerprintOf} the file when it was probed; a different one means the file changed. */
    fingerprint: string;
    probedAt: number;
    /** Set when the probe could not open the file; `tracks` is then empty. */
    error?: 'unreadable' | 'unsupported-container';
    container?: string;
    durationSeconds?: number;
    tracks: IProbeTrack[];
}

/** This device's verdicts on one file. `playbackChecks[parsedPath]`. */
export interface IPlaybackCheck {
    /** `deviceProfile().profileHash` the verdicts were made under. */
    deviceProfile: string;
    checkedAt: number;
    /** Track index → Media3's format support (playable or not: `isTrackPlayable` in analysisLab.ts). */
    support: Record<number, FormatSupport>;
    decodeTest?: {
        /** `kindIndex` of the audio track tested, and whether it produced sound. */
        audioTrack?: number;
        audioOk?: boolean;
        videoTrack?: number;
        videoOk?: boolean;
        /** Video decode speed, content seconds per wall second. */
        videoSpeed?: number;
    };
}

/** Loudness of one playable item (M5). `loudness[itemKey]`, keyed like `mediaOverrides`. */
export interface ILoudnessEntry {
    lufs: number;
    peakDbfs: number;
    spreadLu: number;
    mode: 'sampled' | 'full' | 'group-inherited';
    /** `kindIndex` of the audio track measured. */
    track: number;
    /** The measured file's fingerprint; for an audiobook, its measured parts' joined with '|'. */
    fingerprint: string;
    measuredAt: number;
    /** `season:<show>:<seasonKey>` for an episode measured or inherited as part of its season. */
    groupKey?: string;
    /** parsedPaths actually measured (none for an inherited entry): an audiobook's chosen parts. */
    files?: string[];
}

export type ProbeMap = { [parsedPath: string]: IMediaProbe };
export type PlaybackCheckMap = { [parsedPath: string]: IPlaybackCheck };
export type LoudnessMap = { [itemKey: string]: ILoudnessEntry };

// ─── Playability and track selection (M1) ────────────────────────────────────

/**
 * Whether the in-app player will play a track Media3 rated `support`. 'handled' always plays.
 * ExoPlayer's track selector also plays an 'exceeds-capabilities' track when nothing better is
 * there, and on the M0 Fire HD runs that worked for audio (an MP2 track in a DVB recording) but
 * not for video (a 10-bit HEVC track failed in the decoder, an AV1 track decoded at 0.2× realtime).
 * So it counts as playable for audio only. Everything else ('unsupported-*') never plays.
 */
export function isTrackPlayable(kind: TrackKind, support: FormatSupport): boolean {
    if (support === 'handled') return true;
    return kind === 'audio' && support === 'exceeds-capabilities';
}

/** The parts of a track {@link selectedTrack} looks at (a native `ProbeTrack` or a stored `IProbeTrack`). */
interface SelectableTrack {
    index: number;
    kind: TrackKind;
    kindIndex: number;
    isDefault: boolean;
}

/**
 * `kindIndex` of the track of `kind` the player will try: a 'handled' track before an
 * 'exceeds-capabilities' one (ExoPlayer ranks "within renderer capabilities" first), then the
 * file's default, then file order. Tracks with no verdict count as 'handled'. Undefined when the
 * file has no such track or none the player would try. Language preferences are not modelled.
 */
export function selectedTrack(
    probe: { tracks: readonly SelectableTrack[] } | undefined | null,
    verdicts: readonly { index: number; support: FormatSupport }[] | undefined | null,
    kind: 'audio' | 'video',
): number | undefined {
    const byIndex = new Map<number, FormatSupport>();
    for (const v of verdicts ?? []) byIndex.set(v.index, v.support);
    const rank = (t: SelectableTrack): number => {
        const support = byIndex.get(t.index) ?? 'handled';
        return support === 'handled' ? 2 : support === 'exceeds-capabilities' ? 1 : 0;
    };
    let best: SelectableTrack | undefined;
    for (const t of probe?.tracks ?? []) {
        if (t.kind !== kind) continue;
        const r = rank(t);
        if (r === 0) continue;
        if (!best || r > rank(best) || (r === rank(best) && t.isDefault && !best.isDefault)) best = t;
    }
    return best?.kindIndex;
}

/** A stored check's support map as the verdict list {@link selectedTrack} takes. */
export function verdictsOf(check: IPlaybackCheck | undefined): { index: number; support: FormatSupport }[] {
    return Object.entries(check?.support ?? {}).map(([index, support]) => ({ index: Number(index), support }));
}

// ─── Fingerprint ─────────────────────────────────────────────────────────────

/**
 * `${size}:${lastModified}`, or `${size}` when the provider gives no modification time (plan open
 * question 8), or '' when nothing is known. Compare with `===`: '' only matches '', so a file whose
 * stat is unknown is never mistaken for an unchanged one that had a stat.
 */
export function fingerprintOf(stat: FileStat | null | undefined): string {
    const size = stat?.sizeBytes;
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return '';
    const mod = stat?.lastModifiedMs;
    return typeof mod === 'number' && Number.isFinite(mod) && mod > 0 ? `${size}:${mod}` : `${size}`;
}

// ─── Probe → stored facts ────────────────────────────────────────────────────

const TRACK_FIELDS = [
    'containerMimeType', 'codecs', 'language', 'label', 'width', 'height', 'frameRate',
    'colorTransfer', 'channels', 'sampleRate', 'bitrate',
] as const;

/**
 * The stored facts for a `probe` result, or null when it should not be stored: a timeout or an
 * unexpected failure says nothing lasting about the file, so it is retried rather than recorded.
 * Copies only the known track fields, so nothing the native side adds later leaks into storage.
 */
export function toMediaProbe(result: ProbeResult, now: number): IMediaProbe | null {
    const fingerprint = fingerprintOf(result);
    if (!result.ok) {
        if (result.error !== 'unreadable' && result.error !== 'unsupported-container') return null;
        const failed: IMediaProbe = { fingerprint, probedAt: now, error: result.error, tracks: [] };
        if (result.container) failed.container = result.container;
        return failed;
    }
    const probe: IMediaProbe = {
        fingerprint,
        probedAt: now,
        tracks: result.tracks.map((t) => {
            const track: IProbeTrack = {
                index: t.index,
                kind: t.kind,
                kindIndex: t.kindIndex,
                mimeType: t.mimeType,
                isDefault: t.isDefault,
                isForced: t.isForced,
            };
            for (const key of TRACK_FIELDS) {
                const value = t[key];
                if (value !== undefined && value !== null) (track as unknown as Record<string, unknown>)[key] = value;
            }
            return track;
        }),
    };
    if (result.container) probe.container = result.container;
    if (typeof result.durationSeconds === 'number' && Number.isFinite(result.durationSeconds)) probe.durationSeconds = result.durationSeconds;
    return probe;
}

// ─── What is still in the library ────────────────────────────────────────────

/** The library collections {@link analysisKeysInLibrary} walks. */
export interface AnalysedLibrary {
    mediaLibrary: IMediaLibrary;
    movies: readonly IMediaObject[];
    audiobooks: readonly IMediaAudiobook[];
    personal: readonly IPersonalVideo[];
}

/**
 * Keys that analysis data may be stored under for the library as it is: each video's and audiobook
 * part's `parsedPath` (probes, checks) and each item's override-style key (loudness: `movie:`,
 * `episode:`, `personal:` + parsedPath, `audiobook:` + folderKey). Items carried forward as
 * `unavailable` (their storage is unplugged) count, so their data survives until they come back.
 */
export function analysisKeysInLibrary(lib: AnalysedLibrary): { filePaths: Set<string>; itemKeys: Set<string> } {
    const filePaths = new Set<string>();
    const itemKeys = new Set<string>();
    for (const show of Object.values(lib.mediaLibrary)) {
        for (const season of Object.values(show.seasons)) {
            for (const ep of Object.values(season.episodes)) {
                filePaths.add(ep.parsedPath);
                itemKeys.add(`episode:${ep.parsedPath}`);
            }
        }
    }
    for (const movie of lib.movies) {
        filePaths.add(movie.parsedPath);
        itemKeys.add(`movie:${movie.parsedPath}`);
    }
    for (const video of lib.personal) {
        filePaths.add(video.parsedPath);
        itemKeys.add(`personal:${video.parsedPath}`);
    }
    for (const book of lib.audiobooks) {
        itemKeys.add(`audiobook:${book.folderKey}`);
        for (const part of audioPartFiles(book.files)) filePaths.add(part.parsedPath);
    }
    return { filePaths, itemKeys };
}

/** `map` without the keys `keep` rejects; the same object when nothing is dropped. */
export function retainKeys<T>(map: { [key: string]: T }, keep: (key: string, value: T) => boolean): { [key: string]: T } {
    let out: { [key: string]: T } | null = null;
    for (const [key, value] of Object.entries(map)) {
        if (keep(key, value)) continue;
        if (!out) out = { ...map };
        delete out[key];
    }
    return out ?? map;
}

// ─── Import validation ───────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Whether an imported value looks like an {@link IMediaProbe} (enough to use it safely). */
export function isMediaProbe(v: unknown): v is IMediaProbe {
    if (!isObj(v) || typeof v.fingerprint !== 'string' || !isNum(v.probedAt) || !Array.isArray(v.tracks)) return false;
    if (v.error !== undefined && v.error !== 'unreadable' && v.error !== 'unsupported-container') return false;
    return v.tracks.every((t) => isObj(t) && isNum(t.index) && isNum(t.kindIndex) && typeof t.kind === 'string' && typeof t.mimeType === 'string');
}

/** Whether an imported value looks like an {@link ILoudnessEntry}. */
export function isLoudnessEntry(v: unknown): v is ILoudnessEntry {
    return isObj(v) && isNum(v.lufs) && isNum(v.peakDbfs) && isNum(v.spreadLu) && isNum(v.track) && isNum(v.measuredAt)
        && typeof v.fingerprint === 'string' && (v.mode === 'sampled' || v.mode === 'full' || v.mode === 'group-inherited');
}

// ─── Time estimate (plan §3.4) ───────────────────────────────────────────────

/** The stages the service runs, in order. `loudness` counts measurements, not items (§6.4 groups). */
export type AnalysisStage = 'probe' | 'check' | 'decode' | 'loudness';
export const ANALYSIS_STAGES: readonly AnalysisStage[] = ['probe', 'check', 'decode', 'loudness'];

/** What each stage is called in Settings and in the screen-off notification. */
export const ANALYSIS_STAGE_LABELS: Readonly<Record<AnalysisStage, string>> = {
    probe: 'Reading files',
    check: 'Checking playback',
    loudness: 'Measuring loudness',
    decode: 'Test-playing files',
};

/**
 * Per-item cost before this device has measured anything, from the M0 Fire HD runs (MicroSD):
 * probe median ~1 s, a capability check is a few tens of ms, a decode test (~2 s of audio and
 * ~1 s of video, plus opening the file and starting two codecs) a few seconds, and a sampled
 * loudness measurement (3 minutes of audio at ~8× realtime on run 2, meter B) about 25 s.
 */
export const DEFAULT_STAGE_MS: Readonly<Record<AnalysisStage, number>> = { probe: 1000, check: 50, loudness: 25000, decode: 4000 };

/** How many samples the running average weighs before it becomes a moving average. */
export const TIMING_WINDOW = 50;

/** This device's measured cost per item and stage. Tied to one `deviceProfile`; a new device starts over. */
export interface AnalysisTimings {
    deviceProfile: string;
    stages: Partial<Record<AnalysisStage, { count: number; avgMs: number }>>;
}

/**
 * `timings` with `samples` (wall ms per item) folded in. A cumulative average for the first
 * {@link TIMING_WINDOW} samples, an exponential moving average after that, so the estimate follows
 * the storage the library is on now. Timings from another device profile are discarded.
 */
export function recordStageTimings(
    timings: AnalysisTimings | null | undefined,
    deviceProfile: string,
    samples: readonly { stage: AnalysisStage; ms: number }[],
): AnalysisTimings {
    const stages: AnalysisTimings['stages'] = timings?.deviceProfile === deviceProfile ? { ...timings.stages } : {};
    for (const { stage, ms } of samples) {
        if (!Number.isFinite(ms) || ms < 0) continue;
        const prev = stages[stage] ?? { count: 0, avgMs: 0 };
        const count = prev.count + 1;
        stages[stage] = { count, avgMs: prev.avgMs + (ms - prev.avgMs) / Math.min(count, TIMING_WINDOW) };
    }
    return { deviceProfile, stages };
}

/** Milliseconds per item for `stage` on this device: the measured average, else the default. */
export function stageMs(timings: AnalysisTimings | null | undefined, deviceProfile: string | null, stage: AnalysisStage): number {
    const measured = timings && timings.deviceProfile === deviceProfile ? timings.stages[stage] : undefined;
    return measured && measured.count > 0 ? measured.avgMs : DEFAULT_STAGE_MS[stage];
}

/** Total time for `counts` items per stage: Σ items × per-item cost. */
export function estimateMs(
    counts: Partial<Record<AnalysisStage, number>>,
    timings: AnalysisTimings | null | undefined,
    deviceProfile: string | null,
): number {
    let total = 0;
    for (const stage of ANALYSIS_STAGES) total += (counts[stage] ?? 0) * stageMs(timings, deviceProfile, stage);
    return total;
}

/**
 * A rounded, readable duration: "under a minute", "about 4 min", "about 1 h 20 min". Minutes are
 * rounded to the nearest 5 past 20 minutes and to the nearest 10 past an hour, since a per-item
 * average can't promise more than that.
 */
export function formatEstimate(ms: number): string {
    if (!Number.isFinite(ms) || ms < 60_000) return 'under a minute';
    const minutes = ms / 60_000;
    const step = minutes >= 60 ? 10 : minutes >= 20 ? 5 : 1;
    const rounded = Math.max(1, Math.round(minutes / step) * step);
    if (rounded < 60) return `about ${rounded} min`;
    const h = Math.floor(rounded / 60);
    const m = rounded % 60;
    return m === 0 ? `about ${h} h` : `about ${h} h ${m} min`;
}

// ─── What to analyse, in what order (plan §3.3) ──────────────────────────────

/** One file the service may work on. */
export interface AnalysisFile {
    parsedPath: string;
    /** The SAF uri the native calls open. */
    uri: string;
    kind: 'video' | 'audiobook';
    /** Whether this file gets a decode test: every video, and the first part of each audiobook. */
    decodeTest: boolean;
}

/** The library plus the resume state that orders the work. */
export interface AnalysisLibraryState extends AnalysedLibrary {
    watchProgress: { [parsedPath: string]: unknown };
    listenProgress: { [folderKey: string]: unknown };
}

/**
 * Every file analysis covers, most likely to be played next first: in progress (a resume point),
 * then most recently opened, then most recently added. Items carried forward as `unavailable` are
 * left out (their storage is unplugged); audiobook parts follow their book.
 */
export function listAnalysisFiles(lib: AnalysisLibraryState): AnalysisFile[] {
    type Entry = { files: AnalysisFile[]; inProgress: boolean; lastOpened: number; firstDetected: number };
    const entries: Entry[] = [];
    const video = (m: IMediaObject): Entry => ({
        files: [{ parsedPath: m.parsedPath, uri: m.path, kind: 'video', decodeTest: true }],
        inProgress: lib.watchProgress[m.parsedPath] !== undefined,
        lastOpened: m.lastOpened ?? 0,
        firstDetected: m.firstDetected ?? 0,
    });
    for (const show of Object.values(lib.mediaLibrary)) {
        if (show.unavailable) continue;
        for (const season of Object.values(show.seasons)) {
            for (const ep of Object.values(season.episodes)) if (!ep.unavailable) entries.push(video(ep));
        }
    }
    for (const m of lib.movies) if (!m.unavailable) entries.push(video(m));
    for (const v of lib.personal) if (!v.unavailable) entries.push(video(v));
    for (const book of lib.audiobooks) {
        if (book.unavailable) continue;
        const parts = audioPartFiles(book.files);
        if (parts.length === 0) continue;
        entries.push({
            files: parts.map((p, i) => ({ parsedPath: p.parsedPath, uri: p.path, kind: 'audiobook', decodeTest: i === 0 })),
            inProgress: lib.listenProgress[book.folderKey] !== undefined,
            lastOpened: book.lastOpened ?? 0,
            firstDetected: book.firstDetected ?? 0,
        });
    }
    entries.sort((a, b) =>
        Number(b.inProgress) - Number(a.inProgress) || b.lastOpened - a.lastOpened || b.firstDetected - a.firstDetected);
    const seen = new Set<string>();
    const out: AnalysisFile[] = [];
    for (const e of entries) {
        for (const f of e.files) {
            if (seen.has(f.parsedPath)) continue;
            seen.add(f.parsedPath);
            out.push(f);
        }
    }
    return out;
}

/** What is left to do, per stage, in work order. */
export interface AnalysisWork {
    /** Never probed, or the last probe could not open the file (retried: storage may be back). */
    probe: AnalysisFile[];
    /** Probed and readable, with no verdicts from this device. */
    check: AnalysisFile[];
    /** Decode-test candidates without a decode test on this device (including ones not yet checked). */
    decode: AnalysisFile[];
}

const probeOk = (p: IMediaProbe | undefined): boolean => !!p && !p.error && p.tracks.length > 0;

/**
 * Splits `files` into the work each stage still has, given what is stored. `deviceProfile` null
 * (not known yet) treats every check as missing.
 */
export function planAnalysisWork(
    files: readonly AnalysisFile[],
    probes: ProbeMap,
    checks: PlaybackCheckMap,
    deviceProfile: string | null,
): AnalysisWork {
    const work: AnalysisWork = { probe: [], check: [], decode: [] };
    for (const f of files) {
        const probe = probes[f.parsedPath];
        const check = checks[f.parsedPath];
        const current = !!check && check.deviceProfile === deviceProfile;
        if (!probe || probe.error === 'unreadable') work.probe.push(f);
        else if (probeOk(probe) && !current) work.check.push(f);
        // A file that turns out unreadable or unsupported gets no decode test; until probed it might.
        if (f.decodeTest && (!probe || probeOk(probe)) && !(current && check.decodeTest)) work.decode.push(f);
    }
    return work;
}

/** Items per stage still to run for `work`: files still to probe will also need a check. */
export function workCounts(work: AnalysisWork): Record<Exclude<AnalysisStage, 'loudness'>, number> {
    return { probe: work.probe.length, check: work.probe.length + work.check.length, decode: work.decode.length };
}
