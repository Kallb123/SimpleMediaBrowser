import { createSelector } from '@reduxjs/toolkit';
import { DEFAULT_NORMALISATION, gainFor, planLibrary } from '@/scripts/LoudnessPlanner';
import type { ItemGain, LibraryGainPlan } from '@/scripts/LoudnessPlanner';
import { selectLoudness, selectMediaOverrides } from '@/store/libraryReducer';
import type { RootState } from '@/store/store';

/**
 * The library's loudness targets and per-item gains (plan §7), re-planned whenever a measurement
 * or an override changes. The planner is pure (`scripts/LoudnessPlanner.ts`). Until M7 adds the
 * target settings (§7.2) it plans with the defaults: `auto` targets for both categories.
 */
export const selectLoudnessPlan = createSelector(
    [selectLoudness, selectMediaOverrides],
    (loudness, overrides): LibraryGainPlan => planLibrary(loudness, overrides ?? {}, DEFAULT_NORMALISATION),
);

/** The planned gain of one item (`unmeasured`, 0 dB, when there is nothing to go on). */
export const selectGainForKey = (state: RootState, itemKey: string): ItemGain => gainFor(selectLoudnessPlan(state), itemKey);
