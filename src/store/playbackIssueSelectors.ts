import { createSelector } from '@reduxjs/toolkit';
import { audioPartFiles } from '@/scripts/libraryUtils';
import type { IMediaObject } from '@/scripts/libraryUtils';
import { episodeDisplayLabel, movieDisplayLabel, showDisplayLabel } from '@/scripts/mediaLabels';
import { personalDisplayTitle } from '@/scripts/personalLibrary';
import { codecName, fileIssues, rollupIssues, worstSeverity } from '@/scripts/playbackIssues';
import type { FileIssues, IssueContext, IssueSeverity } from '@/scripts/playbackIssues';
import type { PlaybackCheckMap, ProbeMap } from '@/scripts/libraryAnalysis';
import { selectLibraryAnalysis, selectLibraryAnalysisDevice, selectVideoAudioLanguage } from '@/store/settingsReducer';
import type { RootState } from '@/store/store';

/**
 * Selectors for playback issues (plan §5.3): the issue context from settings, the issues of any set
 * of files, and the library-wide list for Settings. The ranking itself is pure
 * (`scripts/playbackIssues.ts`); the React hook is `hooks/usePlaybackIssues.ts`.
 */

export const selectProbes = (state: RootState): ProbeMap => state.libraryReducer.probes ?? {};
export const selectChecks = (state: RootState): PlaybackCheckMap => state.libraryReducer.playbackChecks ?? {};

export const selectIssueContext = createSelector(
    [selectLibraryAnalysisDevice, selectVideoAudioLanguage],
    (device, language): IssueContext => ({
        deviceProfile: device?.profileHash ?? null,
        hdrTypes: device?.hdrTypes ?? null,
        preferredAudioLanguage: language,
    }),
);

/** parsedPath → number of subtitle files next to the video (scan fact), for videos that have some. */
export const selectSidecarCounts = createSelector(
    [
        (s: RootState) => s.libraryReducer.mediaLibrary,
        (s: RootState) => s.libraryReducer.movies,
        (s: RootState) => s.libraryReducer.personal,
    ],
    (mediaLibrary, movies, personal): ReadonlyMap<string, number> => {
        const out = new Map<string, number>();
        const add = (m: IMediaObject) => {
            if (m.sidecarSubtitles?.length) out.set(m.parsedPath, m.sidecarSubtitles.length);
        };
        for (const show of Object.values(mediaLibrary)) {
            for (const season of Object.values(show.seasons)) for (const ep of Object.values(season.episodes)) add(ep);
        }
        movies.forEach(add);
        (personal ?? []).forEach(add);
        return out;
    },
);

/** Whether issues should show at all: only once the person turned the compatibility check on. */
export const selectIssuesEnabled = (state: RootState): boolean => selectLibraryAnalysis(state).compatibility;

/** The issues of `keys` (file parsedPaths) rolled up into one, from fresh state. For non-React code. */
export function issuesForFiles(state: RootState, keys: readonly string[]): FileIssues {
    const probes = selectProbes(state);
    const checks = selectChecks(state);
    const ctx = selectIssueContext(state);
    const sidecars = selectSidecarCounts(state);
    return rollupIssues(keys.map((k) => fileIssues(probes[k], checks[k], sidecars.get(k) ?? 0, ctx)));
}

// ─── The Playback issues list (settings) ─────────────────────────────────────

export type IssueSection = 'tv' | 'movies' | 'personal' | 'audiobooks';

export interface IssueListEntry {
    /** Unique per entry: the file's parsedPath, or `audiobook:<folderKey>`. */
    key: string;
    section: IssueSection;
    title: string;
    severity: IssueSeverity;
    issues: FileIssues;
    /** The file to describe and to hand to another app (an audiobook's first part with an error, else its first part). */
    file: { parsedPath: string; path: string; filename: string };
}

export interface LibraryIssueSummary {
    entries: IssueListEntry[];
    counts: Record<IssueSeverity, number>;
    /** Files probed / files analysed under this device / all files. */
    probed: number;
    checked: number;
    total: number;
    /** "212 files use AC-3": distinct files per codec, most used first. */
    codecs: { kind: 'video' | 'audio'; name: string; files: number }[];
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Every item with an error or warning (info is left out), worst first, then by section and title. */
export const selectLibraryIssueSummary = createSelector(
    [
        (s: RootState) => s.libraryReducer.mediaLibrary,
        (s: RootState) => s.libraryReducer.movies,
        (s: RootState) => s.libraryReducer.personal,
        (s: RootState) => s.libraryReducer.audiobooks,
        (s: RootState) => s.libraryReducer.mediaOverrides,
        selectProbes,
        selectChecks,
        selectSidecarCounts,
        selectIssueContext,
    ],
    (mediaLibrary, movies, personal, audiobooks, overrides, probes, checks, sidecars, ctx): LibraryIssueSummary => {
        const entries: IssueListEntry[] = [];
        const counts: Record<IssueSeverity, number> = { error: 0, warning: 0, info: 0 };
        let probed = 0;
        let checked = 0;
        let total = 0;
        const codecFiles = new Map<string, { kind: 'video' | 'audio'; name: string; files: number }>();

        const one = (parsedPath: string): FileIssues => {
            total++;
            const probe = probes[parsedPath];
            const issues = fileIssues(probe, checks[parsedPath], sidecars.get(parsedPath) ?? 0, ctx);
            if (issues.probed) probed++;
            if (issues.checked) checked++;
            if (probe) {
                const seen = new Set<string>();
                for (const t of probe.tracks) {
                    if (t.kind !== 'video' && t.kind !== 'audio') continue;
                    const name = codecName(t.mimeType);
                    const id = `${t.kind}:${name}`;
                    if (seen.has(id)) continue;
                    seen.add(id);
                    const entry = codecFiles.get(id) ?? { kind: t.kind, name, files: 0 };
                    entry.files++;
                    codecFiles.set(id, entry);
                }
            }
            return issues;
        };
        const push = (entry: Omit<IssueListEntry, 'severity'>) => {
            const severity = worstSeverity(entry.issues.issues);
            if (severity === 'error' || severity === 'warning') {
                counts[severity]++;
                entries.push({ ...entry, severity });
            }
        };
        const video = (m: IMediaObject, section: IssueSection, title: string) => {
            if (m.unavailable) return;
            push({ key: m.parsedPath, section, title, issues: one(m.parsedPath), file: m });
        };

        for (const [name, show] of Object.entries(mediaLibrary)) {
            if (show.unavailable) continue;
            const showLabel = showDisplayLabel(name, overrides);
            for (const season of Object.values(show.seasons)) {
                for (const ep of Object.values(season.episodes)) {
                    const prefix = `S${pad(season.seasonNumber)}E${pad(ep.episodeNumber)}`;
                    video(ep, 'tv', `${showLabel} · ${episodeDisplayLabel(ep, overrides, prefix)}`);
                }
            }
        }
        for (const m of movies) video(m, 'movies', movieDisplayLabel(m, overrides));
        for (const v of personal ?? []) video(v, 'personal', personalDisplayTitle(v, overrides));
        for (const book of audiobooks) {
            if (book.unavailable) continue;
            const parts = audioPartFiles(book.files);
            if (parts.length === 0) continue;
            const perPart = parts.map((p) => one(p.parsedPath));
            const worstPart = perPart.findIndex((p) => worstSeverity(p.issues) === 'error');
            push({
                key: `audiobook:${book.folderKey}`,
                section: 'audiobooks',
                title: overrides[`audiobook:${book.folderKey}`]?.title ?? book.title,
                issues: rollupIssues(perPart),
                file: parts[Math.max(0, worstPart)],
            });
        }

        const rank: Record<IssueSeverity, number> = { error: 0, warning: 1, info: 2 };
        const sectionOrder: IssueSection[] = ['tv', 'movies', 'personal', 'audiobooks'];
        entries.sort((a, b) =>
            rank[a.severity] - rank[b.severity]
            || sectionOrder.indexOf(a.section) - sectionOrder.indexOf(b.section)
            || a.title.localeCompare(b.title));
        const codecs = [...codecFiles.values()].sort((a, b) => b.files - a.files || a.name.localeCompare(b.name));
        return { entries, counts, probed, checked, total, codecs };
    },
);
