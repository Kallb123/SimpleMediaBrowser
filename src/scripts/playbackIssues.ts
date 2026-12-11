/**
 * Playback compatibility issues (docs/library-analysis-plan.md §5, milestone M4): the stored facts
 * (`IMediaProbe`) and this device's verdicts (`IPlaybackCheck`) turned into a ranked list of
 * problems the in-app player will have with a file. Pure and never stored: issues are recomputed
 * from the data, so a change of setting (the remembered audio language) or device applies at once.
 *
 * Verdicts made under another device profile are ignored (treated as not checked yet), so a file
 * moved to a new device only shows what its probe alone says until the service has re-checked it.
 */
import type { FormatSupport } from '@modules/zibo-media-analysis';
import { isTrackPlayable, selectedTrack, verdictsOf } from '@/scripts/libraryAnalysis';
import type { IMediaProbe, IPlaybackCheck, IProbeTrack } from '@/scripts/libraryAnalysis';
import { preferredTrack } from '@/scripts/VideoPlayback';

/** Every issue, worst first (the order of the §5.2 table, which is also the display order). */
export const ISSUE_CODES = [
    'unreadable',
    'unsupported-container',
    'no-video-decoder',
    'no-audio-decoder',
    'decode-failed',
    'preferred-audio-unsupported',
    'subtitles-unsupported',
    'sidecar-subtitles-ignored',
    'may-stutter',
    'hdr-unsupported',
    'subtitles-basic-styling',
    'no-subtitles',
] as const;

export type IssueCode = (typeof ISSUE_CODES)[number];
export type IssueSeverity = 'error' | 'warning' | 'info';

export const ISSUE_SEVERITY: Readonly<Record<IssueCode, IssueSeverity>> = {
    unreadable: 'error',
    'unsupported-container': 'error',
    'no-video-decoder': 'error',
    'no-audio-decoder': 'error',
    'decode-failed': 'error',
    'preferred-audio-unsupported': 'warning',
    'subtitles-unsupported': 'warning',
    'sidecar-subtitles-ignored': 'warning',
    'may-stutter': 'warning',
    'hdr-unsupported': 'warning',
    'subtitles-basic-styling': 'info',
    'no-subtitles': 'info',
};

const SEVERITY_RANK: Readonly<Record<IssueSeverity, number>> = { info: 1, warning: 2, error: 3 };

/** Decode must run at least this many content-seconds per wall-second, or `may-stutter` is raised. */
export const MIN_REALTIME_FACTOR = 1.2;

/** What the issues depend on besides the file's own data. */
export interface IssueContext {
    /** This device's profile hash; null when not known yet (every check then counts as stale). */
    deviceProfile: string | null;
    /** HDR types the display presents ('hdr10', 'hlg', 'dolby-vision', 'hdr10-plus'); null when not known. */
    hdrTypes: readonly string[] | null;
    /** The in-app player's remembered audio language (`videoAudioLanguage`). */
    preferredAudioLanguage: string | null;
}

/** One file's (or a rolled-up item's) issues, worst first. */
export interface FileIssues {
    issues: IssueCode[];
    /** False until the file has been probed. */
    probed: boolean;
    /** False until it has verdicts from this device; decoder issues are only known after that. */
    checked: boolean;
}

export const NOT_ANALYSED: FileIssues = Object.freeze({ issues: [], probed: false, checked: false }) as FileIssues;

const tracksOf = (probe: IMediaProbe, kind: IProbeTrack['kind']) => probe.tracks.filter((t) => t.kind === kind);

/** Media3 turns text subtitles into 'application/x-media3-cues' and keeps the original MIME in `codecs`. */
export function subtitleFormat(track: Pick<IProbeTrack, 'mimeType' | 'codecs'>): string {
    if (track.mimeType === 'application/x-media3-cues' && track.codecs) return track.codecs;
    return track.mimeType;
}

const isSsa = (t: IProbeTrack) => /ssa|ass/i.test(subtitleFormat(t));

/** The HDR type the display needs for this track, or null for SDR. */
function hdrNeed(t: IProbeTrack): string[] | null {
    if (t.mimeType === 'video/dolby-vision') return ['dolby-vision', 'hdr10', 'hdr10-plus'];
    if (t.colorTransfer === 'pq') return ['hdr10', 'hdr10-plus', 'dolby-vision'];
    if (t.colorTransfer === 'hlg') return ['hlg'];
    return null;
}

/**
 * The issues of one file. `sidecarSubtitles` is how many subtitle files sit next to it (scan
 * fact). A file without video tracks (an audiobook part, an audio-only file) only gets
 * `unreadable`, `unsupported-container`, `no-audio-decoder` and `decode-failed` (§5.2).
 */
export function fileIssues(
    probe: IMediaProbe | undefined,
    check: IPlaybackCheck | undefined,
    sidecarSubtitles: number,
    ctx: IssueContext,
): FileIssues {
    if (!probe) return NOT_ANALYSED;
    const found = new Set<IssueCode>();
    const done = (checked: boolean): FileIssues => ({ issues: ISSUE_CODES.filter((c) => found.has(c)), probed: true, checked });

    if (probe.error === 'unreadable') return found.add('unreadable'), done(false);
    if (probe.error === 'unsupported-container' || probe.tracks.length === 0) return found.add('unsupported-container'), done(false);

    const video = tracksOf(probe, 'video');
    const audio = tracksOf(probe, 'audio');
    const subs = tracksOf(probe, 'subtitle');
    const isVideoFile = video.length > 0;

    // Probe-only facts first: they hold whatever the device.
    if (isVideoFile) {
        if (sidecarSubtitles > 0) found.add('sidecar-subtitles-ignored');
        if (subs.length === 0 && sidecarSubtitles === 0) found.add('no-subtitles');
    }

    const current = !!check && ctx.deviceProfile !== null && check.deviceProfile === ctx.deviceProfile;
    if (!current) {
        if (isVideoFile && subs.length > 0 && subs.every(isSsa)) found.add('subtitles-basic-styling');
        return done(false);
    }

    const support = new Map<number, FormatSupport>(Object.entries(check.support).map(([i, s]) => [Number(i), s]));
    // A track without a verdict counts as playable (the check covers every track it was given).
    const playable = (t: IProbeTrack) => {
        const s = support.get(t.index);
        return s === undefined || isTrackPlayable(t.kind, s);
    };
    const test = check.decodeTest;

    if (isVideoFile) {
        if (!video.some(playable)) found.add('no-video-decoder');
        else if (test?.videoOk === false) found.add('decode-failed');
        else if (test?.videoOk && test.videoSpeed !== undefined && test.videoSpeed < MIN_REALTIME_FACTOR) found.add('may-stutter');

        const playing = video.find((t) => t.kindIndex === selectedTrack(probe, verdictsOf(check), 'video'));
        const need = playing ? hdrNeed(playing) : null;
        if (need && ctx.hdrTypes && !need.some((h) => ctx.hdrTypes!.includes(h))) found.add('hdr-unsupported');
    }

    if (audio.length > 0) {
        if (!audio.some(playable)) {
            found.add('no-audio-decoder');
        } else {
            const selected = selectedTrack(probe, verdictsOf(check), 'audio');
            if (test?.audioOk === false && test.audioTrack === selected) found.add('decode-failed');
            if (isVideoFile) {
                // The track the user would want: their remembered language, else the file's default.
                const preferred = (ctx.preferredAudioLanguage ? preferredTrack(audio, ctx.preferredAudioLanguage) : null)
                    ?? audio.find((t) => t.isDefault) ?? audio[0];
                if (!playable(preferred)) found.add('preferred-audio-unsupported');
            }
        }
    }

    if (isVideoFile && subs.length > 0) {
        if (!subs.some(playable)) found.add('subtitles-unsupported');
        else if (subs.every(isSsa)) found.add('subtitles-basic-styling');
    }
    return done(true);
}

/** An item made of several files (an audiobook, a season, a show): every issue of any file, probed/checked only when all are. */
export function rollupIssues(files: readonly FileIssues[]): FileIssues {
    if (files.length === 0) return NOT_ANALYSED;
    if (files.length === 1) return files[0];
    const found = new Set<IssueCode>();
    let probed = true;
    let checked = true;
    for (const f of files) {
        for (const c of f.issues) found.add(c);
        probed &&= f.probed;
        checked &&= f.checked;
    }
    return { issues: ISSUE_CODES.filter((c) => found.has(c)), probed, checked };
}

/** Worst severity among the codes, or null when there are none. Unknown codes count as info. */
export function worstSeverity(issues: readonly string[]): IssueSeverity | null {
    let worst: IssueSeverity | null = null;
    for (const code of issues) {
        const sev = ISSUE_SEVERITY[code as IssueCode] ?? 'info';
        if (worst === null || SEVERITY_RANK[sev] > SEVERITY_RANK[worst]) worst = sev;
    }
    return worst;
}

/** The badge an item gets: errors and warnings only (info never shows a badge, §5.3). */
export function badgeSeverity(issues: readonly IssueCode[]): 'error' | 'warning' | null {
    const worst = worstSeverity(issues);
    return worst === 'error' || worst === 'warning' ? worst : null;
}

/**
 * Errors that make the in-app player go straight to the "open in another app" prompt instead of
 * trying to load the file. `unreadable` is left out: storage that was unplugged may be back, and a
 * real load fails quickly anyway.
 */
const FAST_PATH: ReadonlySet<IssueCode> = new Set(['unsupported-container', 'no-video-decoder', 'no-audio-decoder', 'decode-failed']);

/** The known error to skip loading for, or null to load normally. */
export function knownPlaybackError(issues: FileIssues): IssueCode | null {
    return issues.issues.find((c) => FAST_PATH.has(c)) ?? null;
}

// ─── Plain-language lines ────────────────────────────────────────────────────

const CODEC_NAMES: Readonly<Record<string, string>> = {
    'audio/vnd.dts': 'DTS',
    'audio/vnd.dts.hd': 'DTS-HD',
    'audio/vnd.dts.hd;profile=lbr': 'DTS Express',
    'audio/vnd.dts.uhd;profile=p2': 'DTS:X',
    'audio/true-hd': 'Dolby TrueHD',
    'audio/ac3': 'Dolby Digital (AC-3)',
    'audio/eac3': 'Dolby Digital Plus (E-AC-3)',
    'audio/eac3-joc': 'Dolby Atmos (E-AC-3)',
    'audio/ac4': 'Dolby AC-4',
    'audio/mpeg-L2': 'MP2',
    'audio/mpeg': 'MP3',
    'audio/mp4a-latm': 'AAC',
    'audio/opus': 'Opus',
    'audio/vorbis': 'Vorbis',
    'audio/flac': 'FLAC',
    'audio/alac': 'ALAC',
    'audio/raw': 'PCM',
    'video/avc': 'H.264',
    'video/hevc': 'HEVC (H.265)',
    'video/av01': 'AV1',
    'video/x-vnd.on2.vp9': 'VP9',
    'video/x-vnd.on2.vp8': 'VP8',
    'video/mpeg2': 'MPEG-2',
    'video/mp4v-es': 'MPEG-4 Part 2',
    'video/dolby-vision': 'Dolby Vision',
    'video/mjpeg': 'Motion JPEG',
    'application/pgs': 'PGS (Blu-ray)',
    'application/vobsub': 'VobSub (DVD)',
    'application/dvbsubs': 'DVB',
    'application/x-subrip': 'SubRip (SRT)',
    'text/x-ssa': 'SSA/ASS',
    'text/vtt': 'WebVTT',
    'application/ttml+xml': 'TTML',
};

/** A readable codec name for a MIME type: 'audio/vnd.dts' → 'DTS'; unknown types come back as given. */
export function codecName(mimeType: string): string {
    return CODEC_NAMES[mimeType] ?? CODEC_NAMES[mimeType.toLowerCase()] ?? mimeType;
}

/** Readable list of the distinct codecs of `tracks`: "DTS", "DTS and AC-3", "PGS, DVB and SRT". */
function codecList(tracks: readonly IProbeTrack[]): string {
    const names = [...new Set(tracks.map((t) => codecName(t.kind === 'subtitle' ? subtitleFormat(t) : t.mimeType)))];
    if (names.length <= 1) return names[0] ?? '';
    return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Short title per issue, for lists and the settings summary. */
export const ISSUE_TITLES: Readonly<Record<IssueCode, string>> = {
    unreadable: "Can't be opened",
    'unsupported-container': 'File type not supported',
    'no-video-decoder': "Picture can't be shown",
    'no-audio-decoder': 'No sound',
    'decode-failed': 'Failed a test play',
    'preferred-audio-unsupported': 'Preferred audio track not supported',
    'subtitles-unsupported': "Subtitles can't be shown",
    'sidecar-subtitles-ignored': 'Subtitle files not used',
    'may-stutter': 'May stutter',
    'hdr-unsupported': 'HDR not supported on this screen',
    'subtitles-basic-styling': 'Subtitles shown with basic styling',
    'no-subtitles': 'No subtitles',
};

const EXTERNAL = 'Try the external player.';

/**
 * One plain-language line per issue for an item's details, naming the codecs when the probe
 * says which (e.g. "No sound: this device can't decode DTS. Try the external player.").
 */
export function issueMessage(code: IssueCode, probe?: IMediaProbe, check?: IPlaybackCheck): string {
    const unplayable = (kind: IProbeTrack['kind']) => {
        const tracks = probe?.tracks.filter((t) => t.kind === kind) ?? [];
        const bad = tracks.filter((t) => {
            const s = check?.support[t.index];
            return s !== undefined && !isTrackPlayable(t.kind, s);
        });
        return codecList(bad.length > 0 ? bad : tracks);
    };
    switch (code) {
        case 'unreadable':
            return "Can't be opened: the file is missing, its storage isn't connected, or the app lost permission to it.";
        case 'unsupported-container':
            return `This type of file isn't supported by the in-app player. ${EXTERNAL}`;
        case 'no-video-decoder': {
            const c = unplayable('video');
            return `Picture can't be shown: this device can't decode ${c || 'its video'}, so you'd only hear the sound. ${EXTERNAL}`;
        }
        case 'no-audio-decoder': {
            const c = unplayable('audio');
            return `No sound: this device can't decode ${c || 'its audio'}. ${EXTERNAL}`;
        }
        case 'decode-failed':
            return `Failed a test play on this device: the decoder claims support but didn't produce ${probe && tracksOf(probe, 'video').length > 0 ? 'picture or sound' : 'sound'}. ${EXTERNAL}`;
        case 'preferred-audio-unsupported': {
            const c = unplayable('audio');
            return `Your preferred audio track${c ? ` (${c})` : ''} can't be played on this device, so another track plays instead.`;
        }
        case 'subtitles-unsupported': {
            const c = unplayable('subtitle');
            return `The subtitles${c ? ` (${c})` : ''} can't be shown by the in-app player. ${EXTERNAL}`;
        }
        case 'sidecar-subtitles-ignored':
            return 'Subtitle files next to this video are not shown by the in-app player, which only uses subtitles inside the file.';
        case 'may-stutter':
            return 'May stutter: this device decoded a test sample slower than real time.';
        case 'hdr-unsupported':
            return "This is an HDR video and this screen can't show HDR, so colours may look washed out.";
        case 'subtitles-basic-styling':
            return 'The subtitles are styled (SSA/ASS); the in-app player shows them with basic styling only.';
        case 'no-subtitles':
            return 'No subtitles.';
    }
}

/**
 * What the player says when it skips loading a file with a known error (§5.3 fast path):
 * `detail` names the codecs involved when the probe says which.
 */
export function knownErrorPrompt(
    code: IssueCode,
    probe: IMediaProbe | undefined,
    check: IPlaybackCheck | undefined,
): { heading: string; message: string; detail?: string } {
    const codecsOf = (kind: IProbeTrack['kind']) => {
        const tracks = probe?.tracks.filter((t) => t.kind === kind) ?? [];
        const bad = tracks.filter((t) => {
            const s = check?.support[t.index];
            return s !== undefined && !isTrackPlayable(t.kind, s);
        });
        return codecList(bad.length > 0 ? bad : tracks) || undefined;
    };
    const audioOnly = !!probe && tracksOf(probe, 'video').length === 0;
    const thing = audioOnly ? 'file' : 'video';
    switch (code) {
        case 'no-audio-decoder':
            return {
                heading: audioOnly ? "This file can't be played here" : 'This video would have no sound',
                message: `This device can't decode the sound in this ${thing}. Another app on this device might be able to play it.`,
                detail: codecsOf('audio'),
            };
        case 'no-video-decoder':
            return {
                heading: "The picture can't be shown",
                message: "This device can't show the picture in this video, so you'd only hear the sound. Another video app might show it.",
                detail: codecsOf('video'),
            };
        case 'decode-failed':
            return {
                heading: `This ${thing} won't play here`,
                message: `It failed a test play on this device. Another app on this device might be able to play it.`,
            };
        default:
            return {
                heading: `This ${thing} won't play here`,
                message: `The in-app player doesn't support this type of file. Another app on this device might be able to play it.`,
                detail: probe?.container,
            };
    }
}
