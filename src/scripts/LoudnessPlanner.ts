/**
 * Loudness targets and gains (docs/library-analysis-plan.md §7, milestone M6). Pure, with no runtime
 * imports: given the stored loudness entries and the person's overrides, how much each item is
 * turned down so a loud and a quiet item play at the same level. Applying the gain to the players
 * is M7 (`playbackGain.ts`).
 *
 * - **Two targets** (§7.1): films, TV and Personal videos share one video target, because a film
 *   followed by an episode is exactly the switch that shouldn't need the remote. Audiobooks have
 *   their own.
 * - **Gain only goes down** (§7.2): both players clamp `volume` to 0…1. `auto` picks the 10th
 *   percentile of the measured items (never below a floor), so ~90 % of items line up exactly and
 *   the quietest tenth play as they are, reported as `below-target` with their shortfall.
 * - **Overrides** (§8.3): a `gainDbOverride` on the item wins, attenuation only.
 *
 * Every item counts once towards a target: a film, an episode (measured or inheriting its season's
 * value) or an audiobook (one value per book). The target re-plans as measurements arrive.
 */
import type { LoudnessMap } from '@/scripts/libraryAnalysis';

export type LoudnessCategory = 'video' | 'audiobook';
export type TargetMode = 'auto' | 'standard' | 'custom';
export type LoudnessStatus = 'unmeasured' | 'adjusted' | 'below-target' | 'overridden';

/** EBU R128 (−23) or ATSC A/85 (−24). */
export type StandardTarget = -23 | -24;

export interface TargetSettings {
    mode: TargetMode;
    /** Used in `standard` mode, and by `auto` until it has {@link MIN_AUTO_SAMPLE} items. */
    standardLufs: StandardTarget;
    /** Used in `custom` mode. */
    customLufs?: number;
}

export interface NormalisationOptions {
    video: TargetSettings;
    audiobook: TargetSettings;
    /** The most an item is turned down. */
    maxCutDb: number;
}

/** `auto`'s lowest target: a target below this leaves speakers short of headroom (guesses kept after M0). */
export const FLOOR_LUFS: Readonly<Record<LoudnessCategory, number>> = { video: -26, audiobook: -20 };
/** `auto` aims at this percentile of the measured items (the quiet end). */
export const AUTO_PERCENTILE = 10;
/** `auto` needs this many measured items per target, else it uses the standard target. */
export const MIN_AUTO_SAMPLE = 8;
export const MAX_CUT_DB = 20;

export const DEFAULT_NORMALISATION: NormalisationOptions = Object.freeze({
    video: Object.freeze({ mode: 'auto', standardLufs: -23 }) as TargetSettings,
    audiobook: Object.freeze({ mode: 'auto', standardLufs: -23 }) as TargetSettings,
    maxCutDb: MAX_CUT_DB,
});

/** Which target an item key (`movie:`, `episode:`, `personal:`, `audiobook:`) belongs to; null for any other key. */
export function categoryOf(itemKey: string): LoudnessCategory | null {
    if (itemKey.startsWith('audiobook:')) return 'audiobook';
    if (itemKey.startsWith('movie:') || itemKey.startsWith('episode:') || itemKey.startsWith('personal:')) return 'video';
    return null;
}

/**
 * The `p`th percentile (0–100) of `values`, interpolating linearly between the closest ranks (the
 * common "R-7" definition: P0 is the minimum, P100 the maximum). Null when there are no finite values.
 */
export function percentileTarget(values: readonly number[], p: number): number | null {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (sorted.length === 0) return null;
    const rank = (Math.min(100, Math.max(0, p)) / 100) * (sorted.length - 1);
    const lo = Math.floor(rank);
    const hi = Math.ceil(rank);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

export interface ResolvedTarget {
    lufs: number;
    /** How it was chosen: `auto` fell back to `standard` when it had too few items (or `custom` had no valid value). */
    source: TargetMode;
    /** Measured items it was chosen from. */
    sampleSize: number;
    /** `auto` sat on the floor (the 10th percentile was quieter). */
    floored?: boolean;
}

/** The target for one category from its items' loudness (§7.2). */
export function resolveTarget(lufsValues: readonly number[], settings: TargetSettings, category: LoudnessCategory): ResolvedTarget {
    const values = lufsValues.filter(Number.isFinite);
    const standard: ResolvedTarget = { lufs: settings.standardLufs, source: 'standard', sampleSize: values.length };
    switch (settings.mode) {
        case 'standard':
            return standard;
        case 'custom':
            return settings.customLufs !== undefined && Number.isFinite(settings.customLufs)
                ? { lufs: settings.customLufs, source: 'custom', sampleSize: values.length }
                : standard;
        case 'auto': {
            if (values.length < MIN_AUTO_SAMPLE) return standard;
            const p = percentileTarget(values, AUTO_PERCENTILE)!;
            const floor = FLOOR_LUFS[category];
            return p < floor
                ? { lufs: floor, source: 'auto', sampleSize: values.length, floored: true }
                : { lufs: p, source: 'auto', sampleSize: values.length };
        }
    }
}

export interface ItemGain {
    /** dB to apply (≤ 0). */
    gainDb: number;
    status: LoudnessStatus;
    /** How far below the target a `below-target` item stays (dB, > 0). */
    shortfallDb?: number;
}

/**
 * The gain for one item (§7.3). Louder than the target: turned down to it, by at most `maxCutDb`.
 * Quieter: left as it is (0 dB) and reported as `below-target` until boost (M8). A finite
 * `gainDbOverride` wins over both, attenuation only. No loudness and no override: `unmeasured`.
 */
export function computeGain(
    lufs: number | undefined,
    target: number,
    opts: { maxCutDb: number; gainDbOverride?: number },
): ItemGain {
    if (opts.gainDbOverride !== undefined && Number.isFinite(opts.gainDbOverride)) {
        return { gainDb: Math.min(0, opts.gainDbOverride), status: 'overridden' };
    }
    if (lufs === undefined || !Number.isFinite(lufs)) return { gainDb: 0, status: 'unmeasured' };
    const raw = target - lufs;
    if (raw <= 0) return { gainDb: Math.max(raw, -Math.abs(opts.maxCutDb)), status: 'adjusted' };
    return { gainDb: 0, status: 'below-target', shortfallDb: raw };
}

/** A player `volume` for `gainDb`: 10^(gainDb/20), clamped to 0…1 (1 for anything not a number). */
export function gainToVolume(gainDb: number): number {
    if (Number.isNaN(gainDb)) return 1;
    return Math.min(1, Math.max(0, Math.pow(10, gainDb / 20)));
}

export interface GroupCohesion {
    /** Every value lies within the tolerance of every other. */
    cohesive: boolean;
    rangeLu: number;
    meanLufs: number;
}

/** Whether a group (a season's probe set, a book's parts) is uniform enough to share one value (§6.4). Null when empty. */
export function groupCohesion(lufsValues: readonly number[], toleranceLu: number): GroupCohesion | null {
    if (lufsValues.length === 0) return null;
    const rangeLu = Math.max(...lufsValues) - Math.min(...lufsValues);
    return {
        cohesive: rangeLu <= toleranceLu,
        rangeLu,
        meanLufs: lufsValues.reduce((a, b) => a + b, 0) / lufsValues.length,
    };
}

/** The members measured for a group: first, middle and last (all of them when three or fewer). */
export function selectProbeSet<T>(list: readonly T[]): T[] {
    if (list.length <= 3) return [...list];
    return [list[0], list[Math.floor((list.length - 1) / 2)], list[list.length - 1]];
}

export interface CategorySummary {
    target: ResolvedTarget;
    /** Items with a loudness value. */
    measured: number;
    adjusted: number;
    belowTarget: number;
    overridden: number;
    /** The largest `below-target` shortfall (dB), 0 when none. */
    maxShortfallDb: number;
}

export interface LibraryGainPlan {
    targets: Record<LoudnessCategory, ResolvedTarget>;
    /** Every item with a loudness value or a gain override, by item key. */
    items: Record<string, ItemGain & { category: LoudnessCategory }>;
    summary: Record<LoudnessCategory, CategorySummary>;
}

/** What `planLibrary` reads from an item's overrides (`IMediaOverride.gainDbOverride`). */
export type GainOverrides = { readonly [itemKey: string]: { gainDbOverride?: number } | undefined };

/** Targets for both categories and the gain of every item (§7). */
export function planLibrary(loudness: LoudnessMap, overrides: GainOverrides, opts: NormalisationOptions = DEFAULT_NORMALISATION): LibraryGainPlan {
    const values: Record<LoudnessCategory, number[]> = { video: [], audiobook: [] };
    for (const [key, entry] of Object.entries(loudness)) {
        const category = categoryOf(key);
        if (category && Number.isFinite(entry.lufs)) values[category].push(entry.lufs);
    }
    const targets: Record<LoudnessCategory, ResolvedTarget> = {
        video: resolveTarget(values.video, opts.video, 'video'),
        audiobook: resolveTarget(values.audiobook, opts.audiobook, 'audiobook'),
    };
    const emptySummary = (target: ResolvedTarget): CategorySummary => ({
        target, measured: target.sampleSize, adjusted: 0, belowTarget: 0, overridden: 0, maxShortfallDb: 0,
    });
    const summary: Record<LoudnessCategory, CategorySummary> = {
        video: emptySummary(targets.video),
        audiobook: emptySummary(targets.audiobook),
    };

    const items: LibraryGainPlan['items'] = {};
    const keys = new Set([
        ...Object.keys(loudness),
        ...Object.keys(overrides).filter((k) => overrides[k]?.gainDbOverride !== undefined),
    ]);
    for (const key of keys) {
        const category = categoryOf(key);
        if (!category) continue;
        const gain = computeGain(loudness[key]?.lufs, targets[category].lufs, {
            maxCutDb: opts.maxCutDb,
            gainDbOverride: overrides[key]?.gainDbOverride,
        });
        items[key] = { ...gain, category };
        const s = summary[category];
        if (gain.status === 'adjusted') s.adjusted++;
        else if (gain.status === 'overridden') s.overridden++;
        else if (gain.status === 'below-target') {
            s.belowTarget++;
            s.maxShortfallDb = Math.max(s.maxShortfallDb, gain.shortfallDb ?? 0);
        }
    }
    return { targets, items, summary };
}

/** The gain of one item from a plan: `unmeasured` (0 dB) when the plan doesn't have it. */
export function gainFor(plan: LibraryGainPlan, itemKey: string): ItemGain {
    return plan.items[itemKey] ?? { gainDb: 0, status: 'unmeasured' };
}

/** "−23.4 LUFS" with a real minus sign. */
export const formatLufs = (lufs: number): string => `${lufs < 0 ? '−' : ''}${Math.abs(lufs).toFixed(1)} LUFS`;

/**
 * The summary after analysis (§7.3), one sentence per target:
 * "Video: 612 measured, target −25.1 LUFS, 548 levelled, 64 still quieter (up to 4.2 dB)."
 */
export function describeGainPlan(plan: LibraryGainPlan, opts: NormalisationOptions = DEFAULT_NORMALISATION): string[] {
    const line = (label: string, noun: (n: number) => string, s: CategorySummary, mode: TargetMode): string => {
        if (s.measured === 0) return `${label}: nothing measured yet.`;
        const t = s.target;
        const how = t.source === 'auto'
            ? (t.floored ? ' (the lowest automatic target)' : '')
            : t.source === 'custom'
                ? ' (custom)'
                : mode === 'auto'
                    ? ` (standard until ${MIN_AUTO_SAMPLE} are measured)`
                    : ' (standard)';
        const parts = [`${label}: ${noun(s.measured)}`, `target ${formatLufs(t.lufs)}${how}`];
        if (s.belowTarget === 0 && s.overridden === 0) {
            parts.push('all levelled');
        } else {
            parts.push(`${s.adjusted} levelled`);
            if (s.belowTarget > 0) parts.push(`${s.belowTarget} still quieter (up to ${s.maxShortfallDb.toFixed(1)} dB)`);
            if (s.overridden > 0) parts.push(`${s.overridden} set by hand`);
        }
        return `${parts.join(', ')}.`;
    };
    return [
        line('Video', (n) => `${n} measured`, plan.summary.video, opts.video.mode),
        line('Audiobooks', (n) => `${n} ${n === 1 ? 'book' : 'books'}`, plan.summary.audiobook, opts.audiobook.mode),
    ];
}
