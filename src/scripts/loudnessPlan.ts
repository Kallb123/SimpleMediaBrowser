/**
 * Loudness measurement planning (docs/library-analysis-plan.md §6, milestone M5). Pure: given the
 * library and what is stored, which measurements are still to do, grouped as §6.4 says:
 *
 * - **TV seasons**: measure a probe set (first, middle and last episode). Within
 *   {@link GROUP_TOLERANCE_LU} of each other, every other episode inherits their mean; otherwise
 *   each episode is measured. Seasons of up to three episodes are measured episode by episode.
 * - **Audiobooks**: one value per book, the mean of its first, middle and last parts (every part
 *   of a book with three or fewer).
 * - **Films and Personal videos**: individually.
 *
 * Entries are keyed like `mediaOverrides` (`episode:`, `movie:`, `personal:` + parsedPath,
 * `audiobook:` + folderKey). An entry is current while its fingerprint matches the probe(s) of the
 * file(s) it measured and it measured the track the player would pick now. Measurement is sampled
 * (Kallum's M0 decision: the full pass is too slow on the Fire HD) unless the track is shorter than
 * the sample, which then costs no more to measure whole.
 */
import type { FormatSupport, LoudnessResult, LoudnessWindow } from '@modules/zibo-media-analysis';
import { isTrackPlayable, listAnalysisFiles, selectedTrack, verdictsOf } from '@/scripts/libraryAnalysis';
import type { AnalysisLibraryState, ILoudnessEntry, IMediaProbe, IPlaybackCheck, LoudnessMap, PlaybackCheckMap, ProbeMap } from '@/scripts/libraryAnalysis';
import { audioPartFiles } from '@/scripts/libraryUtils';
import { fileIssues, knownPlaybackError } from '@/scripts/playbackIssues';
import { preferredTrack } from '@/scripts/VideoPlayback';

/** Sampled mode: this many windows of {@link WINDOW_SECONDS} (3 minutes of audio, whatever the length). */
export const SAMPLE_WINDOWS = 12;
export const WINDOW_SECONDS = 15;
/** A season's probe set within this many LU of each other counts as uniform. */
export const GROUP_TOLERANCE_LU = 1.5;
/** A per-window spread above this means the sampled value may be off; shown on the item (§6.3). */
export const HIGH_SPREAD_LU = 4;
/** The most measurements a background run makes (each is ~20–35 s on the Fire HD). */
export const BACKGROUND_LOUDNESS_BUDGET = 10;

/**
 * `n` evenly spaced windows of `windowSeconds` between `from`·d and `to`·d; the first starts at
 * from·d and the last ends at to·d. Returns [] ("measure the full track") when the track is shorter
 * than n·windowSeconds or the duration is not a positive finite number.
 *
 * scripts/analysis-reference.mjs re-implements this exactly; keep the two in step.
 */
export function sampleWindows(durationSeconds: number, n = SAMPLE_WINDOWS, windowSeconds = WINDOW_SECONDS, from = 0.05, to = 0.95): LoudnessWindow[] {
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

/**
 * `kindIndex` of the audio track to measure: the one the player will pick. That is the remembered
 * language's track when one plays, else the track ExoPlayer selects (`selectedTrack`). Undefined
 * when no audio track plays (nothing to measure).
 */
export function loudnessTrack(probe: IMediaProbe, check: IPlaybackCheck, preferredLanguage: string | null): number | undefined {
    const support = new Map<number, FormatSupport>(verdictsOf(check).map((v) => [v.index, v.support]));
    const playable = probe.tracks.filter((t) => t.kind === 'audio' && isTrackPlayable('audio', support.get(t.index) ?? 'handled'));
    if (playable.length === 0) return undefined;
    const preferred = preferredLanguage ? preferredTrack(playable, preferredLanguage) : null;
    return preferred?.kindIndex ?? selectedTrack(probe, verdictsOf(check), 'audio');
}

/** One file to measure. */
export interface LoudnessFile {
    parsedPath: string;
    uri: string;
    track: number;
    durationSeconds?: number;
    fingerprint: string;
}

/** What a measurement stores per file, before it becomes an entry. */
export interface FileLoudness {
    lufs: number;
    peakDbfs: number;
    spreadLu: number;
    mode: 'sampled' | 'full';
}

export type LoudnessJob =
    /** A film, Personal video or episode measured on its own (`groupKey` for a season's member). */
    | { kind: 'item'; itemKey: string; file: LoudnessFile; groupKey?: string }
    /** A season's probe set (only the members still to measure); then the season is resolved. */
    | { kind: 'group'; groupKey: string; probeSet: { itemKey: string; file: LoudnessFile }[] }
    /** Episodes that inherit their uniform season's mean: no measurement. */
    | { kind: 'inherit'; groupKey: string; members: { itemKey: string; file: LoudnessFile }[]; from: FileLoudness }
    /** An audiobook: measure `files` (those not current yet are all re-measured together). */
    | { kind: 'book'; itemKey: string; files: LoudnessFile[] };

/** Measurements a job costs (for the estimate). */
export function jobMeasurements(job: LoudnessJob): number {
    switch (job.kind) {
        case 'item': return 1;
        case 'group': return job.probeSet.length;
        case 'inherit': return 0;
        case 'book': return job.files.length;
    }
}

export function loudnessMeasurements(jobs: readonly LoudnessJob[]): number {
    return jobs.reduce((n, j) => n + jobMeasurements(j), 0);
}

const asFileLoudness = (e: ILoudnessEntry | undefined): FileLoudness | undefined =>
    e && { lufs: e.lufs, peakDbfs: e.peakDbfs, spreadLu: e.spreadLu, mode: e.mode === 'full' ? 'full' : 'sampled' };

/** A stored entry for one file is current: same file, same track. */
function currentFor(entry: ILoudnessEntry | undefined, file: LoudnessFile): boolean {
    return !!entry && entry.fingerprint === file.fingerprint && entry.track === file.track;
}

/** Fingerprint of a book entry: its measured parts' fingerprints, in order. */
export function bookFingerprint(files: readonly LoudnessFile[]): string {
    return files.map((f) => f.fingerprint).join('|');
}

/** First, middle and last of `list` (all of it when three or fewer). */
export function probeSetOf<T>(list: readonly T[]): T[] {
    if (list.length <= 3) return [...list];
    return [list[0], list[Math.floor((list.length - 1) / 2)], list[list.length - 1]];
}

export interface LoudnessPlanInput extends AnalysisLibraryState {
    probes: ProbeMap;
    playbackChecks: PlaybackCheckMap;
    loudness: LoudnessMap;
}

/**
 * The loudness work left, most likely to be played next first (the order of `listAnalysisFiles`).
 * Files need a readable probe and verdicts from this device (`deviceProfile`) to be measured, so
 * the right track is chosen, and no known playback error (`knownPlaybackError`); `skip` holds files
 * whose measurement failed this session.
 */
export function planLoudnessWork(
    lib: LoudnessPlanInput,
    deviceProfile: string | null,
    preferredLanguage: string | null,
    skip: ReadonlySet<string> = new Set(),
): LoudnessJob[] {
    const order = new Map<string, number>();
    listAnalysisFiles(lib).forEach((f, i) => order.set(f.parsedPath, i));

    const fileFor = (parsedPath: string, uri: string, language: string | null): LoudnessFile | null => {
        if (skip.has(parsedPath) || !order.has(parsedPath)) return null;
        const probe = lib.probes[parsedPath];
        const check = lib.playbackChecks[parsedPath];
        if (!probe || probe.error || probe.tracks.length === 0 || !check || check.deviceProfile !== deviceProfile) return null;
        // A file the player won't play (no picture, no sound, failed a test play) goes to another
        // app, where an in-app volume can't apply: not worth a measurement.
        if (knownPlaybackError(fileIssues(probe, check, 0, { deviceProfile, hdrTypes: null, preferredAudioLanguage: language }))) return null;
        const track = loudnessTrack(probe, check, language);
        if (track === undefined) return null;
        return { parsedPath, uri, track, durationSeconds: probe.durationSeconds, fingerprint: probe.fingerprint };
    };

    const jobs: { job: LoudnessJob; rank: number }[] = [];
    const add = (job: LoudnessJob, files: readonly LoudnessFile[]) => {
        const rank = Math.min(...files.map((f) => order.get(f.parsedPath) ?? Infinity));
        jobs.push({ job, rank });
    };

    for (const [showName, show] of Object.entries(lib.mediaLibrary)) {
        if (show.unavailable) continue;
        for (const [seasonKey, season] of Object.entries(show.seasons)) {
            const groupKey = `season:${showName}:${seasonKey}`;
            const members = Object.values(season.episodes)
                .filter((ep) => !ep.unavailable)
                .sort((a, b) => a.episodeNumber - b.episodeNumber || a.parsedPath.localeCompare(b.parsedPath))
                .map((ep) => ({ itemKey: `episode:${ep.parsedPath}`, file: fileFor(ep.parsedPath, ep.path, preferredLanguage) }))
                .filter((m): m is { itemKey: string; file: LoudnessFile } => m.file !== null);
            const missing = members.filter((m) => !currentFor(lib.loudness[m.itemKey], m.file));
            if (missing.length === 0) continue;
            if (members.length <= 3) {
                for (const m of missing) add({ kind: 'item', itemKey: m.itemKey, file: m.file }, [m.file]);
                continue;
            }
            const probeSet = probeSetOf(members);
            const probeMissing = probeSet.filter((m) => !currentFor(lib.loudness[m.itemKey], m.file));
            if (probeMissing.length > 0) {
                add({ kind: 'group', groupKey, probeSet: probeMissing }, probeMissing.map((m) => m.file));
                continue;
            }
            // A probe-set member may itself hold an inherited value (the set moved as episodes were added); it still counts.
            const measured = probeSet.map((m) => asFileLoudness(lib.loudness[m.itemKey]));
            const uniform = groupMean(measured, GROUP_TOLERANCE_LU);
            if (uniform) {
                add({ kind: 'inherit', groupKey, members: missing, from: uniform }, missing.map((m) => m.file));
            } else {
                for (const m of missing) add({ kind: 'item', itemKey: m.itemKey, file: m.file, groupKey }, [m.file]);
            }
        }
    }

    for (const m of lib.movies) {
        if (m.unavailable) continue;
        const file = fileFor(m.parsedPath, m.path, preferredLanguage);
        const itemKey = `movie:${m.parsedPath}`;
        if (file && !currentFor(lib.loudness[itemKey], file)) add({ kind: 'item', itemKey, file }, [file]);
    }
    for (const v of lib.personal) {
        if (v.unavailable) continue;
        const file = fileFor(v.parsedPath, v.path, preferredLanguage);
        const itemKey = `personal:${v.parsedPath}`;
        if (file && !currentFor(lib.loudness[itemKey], file)) add({ kind: 'item', itemKey, file }, [file]);
    }
    for (const book of lib.audiobooks) {
        if (book.unavailable) continue;
        // Audiobooks have no remembered language: the player plays the file's own pick.
        const parts = audioPartFiles(book.files)
            .map((p) => fileFor(p.parsedPath, p.path, null))
            .filter((f): f is LoudnessFile => f !== null);
        if (parts.length === 0) continue;
        const chosen = probeSetOf(parts);
        const itemKey = `audiobook:${book.folderKey}`;
        const entry = lib.loudness[itemKey];
        if (entry && entry.fingerprint === bookFingerprint(chosen) && entry.track === chosen[0].track) continue;
        add({ kind: 'book', itemKey, files: chosen }, chosen);
    }

    jobs.sort((a, b) => a.rank - b.rank);
    return jobs.map((j) => j.job);
}

/**
 * The mean of `entries` when all exist and lie within `toleranceLu` of each other, else null.
 * The peak is the highest (so a later boost never clips the loudest), the spread the largest.
 */
export function groupMean(entries: readonly (FileLoudness | undefined)[], toleranceLu: number): FileLoudness | null {
    if (entries.length === 0 || entries.some((e) => !e)) return null;
    const list = entries as FileLoudness[];
    const lufs = list.map((e) => e.lufs);
    if (Math.max(...lufs) - Math.min(...lufs) > toleranceLu) return null;
    return {
        lufs: lufs.reduce((a, b) => a + b, 0) / lufs.length,
        peakDbfs: Math.max(...list.map((e) => e.peakDbfs)),
        spreadLu: Math.max(...list.map((e) => e.spreadLu)),
        mode: list.every((e) => e.mode === 'full') ? 'full' : 'sampled',
    };
}

/** What to store from a meter result, or null when it measured nothing usable (failed, or silence). */
export function fileLoudness(result: LoudnessResult): FileLoudness | null {
    if (!result.ok || result.integratedLufs === null || !Number.isFinite(result.integratedLufs)) return null;
    const peak = result.samplePeakDbfs ?? result.truePeakDbtp;
    return {
        lufs: result.integratedLufs,
        // A track with no peak reading at all is effectively silent; keep a finite floor for JSON.
        peakDbfs: peak !== null && Number.isFinite(peak) ? peak : -120,
        spreadLu: Number.isFinite(result.spreadLu) ? result.spreadLu : 0,
        mode: result.mode,
    };
}

/** A stored entry for one measured file. */
export function itemEntry(m: FileLoudness, file: LoudnessFile, now: number, groupKey?: string): ILoudnessEntry {
    return { ...m, track: file.track, fingerprint: file.fingerprint, measuredAt: now, files: [file.parsedPath], ...(groupKey ? { groupKey } : {}) };
}

/** A stored entry for an episode that inherits its season's mean (no file measured). */
export function inheritedEntry(from: FileLoudness, file: LoudnessFile, groupKey: string, now: number): ILoudnessEntry {
    return { ...from, mode: 'group-inherited', track: file.track, fingerprint: file.fingerprint, measuredAt: now, groupKey };
}

/** A stored entry for an audiobook: the mean of its measured parts (null if any failed). */
export function bookEntry(parts: readonly (FileLoudness | null)[], files: readonly LoudnessFile[], now: number): ILoudnessEntry | null {
    const mean = groupMean(parts.map((p) => p ?? undefined), Infinity);
    if (!mean) return null;
    return { ...mean, track: files[0].track, fingerprint: bookFingerprint(files), measuredAt: now, files: files.map((f) => f.parsedPath) };
}


/**
 * Measurements still to make, for the estimate: the planned ones, plus a rough count for items
 * none of whose files can be planned yet (not probed or checked on this device): one per film or
 * Personal video, up to three per season or audiobook (assuming a uniform season).
 */
export function estimateLoudnessMeasurements(lib: LoudnessPlanInput, deviceProfile: string | null, preferredLanguage: string | null): number {
    const planned = loudnessMeasurements(planLoudnessWork(lib, deviceProfile, preferredLanguage));
    const ready = (parsedPath: string): boolean => {
        const probe = lib.probes[parsedPath];
        const check = lib.playbackChecks[parsedPath];
        return !!probe && (!!probe.error || (!!check && check.deviceProfile === deviceProfile));
    };
    let rough = 0;
    const group = (paths: string[]) => {
        if (paths.length > 0 && !paths.some(ready)) rough += Math.min(paths.length, 3);
    };
    for (const show of Object.values(lib.mediaLibrary)) {
        if (show.unavailable) continue;
        for (const season of Object.values(show.seasons)) {
            group(Object.values(season.episodes).filter((e) => !e.unavailable).map((e) => e.parsedPath));
        }
    }
    for (const m of [...lib.movies, ...lib.personal]) if (!m.unavailable && !ready(m.parsedPath)) rough++;
    for (const book of lib.audiobooks) if (!book.unavailable) group(audioPartFiles(book.files).map((p) => p.parsedPath));
    return planned + rough;
}
