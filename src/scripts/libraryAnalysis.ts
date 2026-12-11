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
    fingerprint: string;
    measuredAt: number;
    groupKey?: string;
}

export type ProbeMap = { [parsedPath: string]: IMediaProbe };
export type PlaybackCheckMap = { [parsedPath: string]: IPlaybackCheck };
export type LoudnessMap = { [itemKey: string]: ILoudnessEntry };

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
