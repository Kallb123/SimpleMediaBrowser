/**
 * The volume the in-app players use for an item (docs/library-analysis-plan.md §8, milestone M7):
 * the loudness planner's gain turned into a player `volume`, or full volume when normalisation is
 * off or the item is not measured. State is a parameter so `AudiobookPlayer` can pass
 * `librarySink.getState()` (it must not import `@/store/store`).
 */
import { gainToVolume } from '@/scripts/LoudnessPlanner';
import type { LoudnessStatus } from '@/scripts/LoudnessPlanner';
import { selectGainForKey } from '@/store/loudnessSelectors';
import type { LoudnessPlanState } from '@/store/loudnessSelectors';

export interface PlaybackGain {
    /** The player `volume`, 0…1. */
    volume: number;
    /** The gain behind it (dB, ≤ 0). */
    gainDb: number;
    /** Why: the planner's status, or `off` while normalisation is switched off. */
    status: LoudnessStatus | 'off';
}

const FULL_VOLUME: PlaybackGain = Object.freeze({ volume: 1, gainDb: 0, status: 'off' });

/** The volume and gain for an item key (`movie:`, `episode:`, `personal:` + parsedPath, `audiobook:` + folderKey). */
export function playbackGainFor(itemKey: string, state: LoudnessPlanState): PlaybackGain {
    if (!state.settingsReducer.libraryAnalysis?.normalisation) return FULL_VOLUME;
    const gain = selectGainForKey(state, itemKey);
    return { volume: gainToVolume(gain.gainDb), gainDb: gain.gainDb, status: gain.status };
}

/** Just the volume (1 when normalisation is off or the item is unmeasured). */
export function playbackVolumeFor(itemKey: string, state: LoudnessPlanState): number {
    return playbackGainFor(itemKey, state).volume;
}

/** "−4.2 dB (adjusted), volume 0.62" for the log. */
export function describePlaybackGain(gain: PlaybackGain): string {
    if (gain.status === 'off') return 'normalisation off, full volume';
    const db = gain.gainDb === 0 ? '0 dB' : `${gain.gainDb < 0 ? '−' : ''}${Math.abs(gain.gainDb).toFixed(1)} dB`;
    return `${db} (${gain.status}), volume ${gain.volume.toFixed(2)}`;
}

/** Whether the player has turned this item down, so a "full volume" control has something to undo. */
export const isTurnedDown = (gain: PlaybackGain): boolean => gain.volume < 0.995;
