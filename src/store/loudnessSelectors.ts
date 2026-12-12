import { createSelector } from '@reduxjs/toolkit';
import { gainFor, planLibrary } from '@/scripts/LoudnessPlanner';
import type { ItemGain, LibraryGainPlan } from '@/scripts/LoudnessPlanner';
import { selectNormalisationOptions } from '@/store/settingsReducer';
import type { RootState } from '@/store/store';

/** What planning reads. Narrower than RootState so `AudiobookPlayer` can pass `librarySink.getState()`. */
export type LoudnessPlanState = Pick<RootState, 'libraryReducer' | 'settingsReducer'>;

/**
 * The library's loudness targets and per-item gains (plan §7), re-planned whenever a measurement,
 * an override or a target setting changes. The planner is pure (`scripts/LoudnessPlanner.ts`).
 */
export const selectLoudnessPlan = createSelector(
    [
        (state: LoudnessPlanState) => state.libraryReducer.loudness,
        (state: LoudnessPlanState) => state.libraryReducer.mediaOverrides,
        selectNormalisationOptions,
    ],
    (loudness, overrides, options): LibraryGainPlan => planLibrary(loudness ?? {}, overrides ?? {}, options),
);

/** The planned gain of one item (`unmeasured`, 0 dB, when there is nothing to go on). */
export const selectGainForKey = (state: LoudnessPlanState, itemKey: string): ItemGain => gainFor(selectLoudnessPlan(state), itemKey);
