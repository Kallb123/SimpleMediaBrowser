import { configureStore } from '@reduxjs/toolkit';
import libraryReducer, { setLoudnessEntries, setMediaOverride } from '@/store/libraryReducer';
import settingsReducer, { selectFullVolumeButtonEnabled, selectNormalisationOptions, setFullVolumeButtonEnabled, setLibraryAnalysis, setLoudnessTarget } from '@/store/settingsReducer';
import type { ILoudnessEntry } from '@/scripts/libraryAnalysis';
import { DEFAULT_NORMALISATION } from '@/scripts/LoudnessPlanner';
import { describePlaybackGain, isTurnedDown, playbackGainFor, playbackVolumeFor } from '@/scripts/playbackGain';

const entry = (lufs: number): ILoudnessEntry => ({ lufs, peakDbfs: -1, spreadLu: 1, mode: 'sampled', track: 0, fingerprint: 'fp', measuredAt: 1 });
const makeStore = () => configureStore({ reducer: { libraryReducer, settingsReducer } });

describe('playbackGainFor', () => {
  let store: ReturnType<typeof makeStore>;
  beforeEach(() => {
    store = makeStore();
    // Ten films from −30 to −12 LUFS: auto target = P10 = −28.2, below the −26 floor, so −26.
    store.dispatch(setLoudnessEntries(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`movie:m${i}.mkv`, entry(-30 + 2 * i)]))));
    store.dispatch(setLoudnessEntries({ 'audiobook:book': entry(-14) }));
  });

  it('is full volume while normalisation is off', () => {
    expect(playbackGainFor('movie:m9.mkv', store.getState())).toEqual({ volume: 1, gainDb: 0, status: 'off' });
    expect(playbackVolumeFor('movie:m9.mkv', store.getState())).toBe(1);
  });

  it('turns loud items down to the target and leaves quiet and unmeasured ones alone', () => {
    store.dispatch(setLibraryAnalysis({ normalisation: true }));
    const loud = playbackGainFor('movie:m9.mkv', store.getState()); // −12 → −26: 14 dB down
    expect(loud.status).toBe('adjusted');
    expect(loud.gainDb).toBeCloseTo(-14, 5);
    expect(loud.volume).toBeCloseTo(Math.pow(10, -14 / 20), 5);
    expect(playbackGainFor('movie:m0.mkv', store.getState())).toMatchObject({ volume: 1, status: 'below-target' });
    expect(playbackGainFor('episode:new.mkv', store.getState())).toEqual({ volume: 1, gainDb: 0, status: 'unmeasured' });
    // Audiobooks have their own target: one book, so the standard −23 until 8 are measured.
    expect(playbackGainFor('audiobook:book', store.getState()).gainDb).toBeCloseTo(-9, 5);
  });

  it('uses the target settings and the per-item override', () => {
    store.dispatch(setLibraryAnalysis({ normalisation: true }));
    store.dispatch(setLoudnessTarget({ category: 'video', settings: { mode: 'standard', standardLufs: -24 } }));
    expect(playbackGainFor('movie:m9.mkv', store.getState()).gainDb).toBeCloseTo(-12, 5);
    store.dispatch(setMediaOverride({ key: 'movie:m9.mkv', override: { gainDbOverride: -3 } }));
    expect(playbackGainFor('movie:m9.mkv', store.getState())).toMatchObject({ gainDb: -3, status: 'overridden' });
    store.dispatch(setMediaOverride({ key: 'movie:m9.mkv', override: { gainDbOverride: undefined } }));
    expect(playbackGainFor('movie:m9.mkv', store.getState()).status).toBe('adjusted');
  });

  it('caps the cut at 20 dB', () => {
    store.dispatch(setLibraryAnalysis({ normalisation: true }));
    store.dispatch(setLoudnessEntries({ 'personal:loud.mp4': entry(0) }));
    expect(playbackGainFor('personal:loud.mp4', store.getState()).gainDb).toBe(-20);
  });
});

describe('describePlaybackGain / isTurnedDown', () => {
  it('describes the gain for the log', () => {
    expect(describePlaybackGain({ volume: 1, gainDb: 0, status: 'off' })).toBe('normalisation off, full volume');
    expect(describePlaybackGain({ volume: 0.5, gainDb: -6.02, status: 'adjusted' })).toBe('−6.0 dB (adjusted), volume 0.50');
    expect(describePlaybackGain({ volume: 1, gainDb: 0, status: 'unmeasured' })).toBe('0 dB (unmeasured), volume 1.00');
  });

  it('only counts a real cut as turned down', () => {
    expect(isTurnedDown({ volume: 1, gainDb: 0, status: 'adjusted' })).toBe(false);
    expect(isTurnedDown({ volume: 0.9, gainDb: -0.9, status: 'adjusted' })).toBe(true);
  });
});

describe('loudness target settings', () => {
  it('default to auto for both and keep the other target when one changes', () => {
    const store = makeStore();
    expect(selectNormalisationOptions(store.getState())).toBe(DEFAULT_NORMALISATION);
    store.dispatch(setLoudnessTarget({ category: 'audiobook', settings: { mode: 'custom', customLufs: -18 } }));
    expect(selectNormalisationOptions(store.getState())).toEqual({
      video: { mode: 'auto', standardLufs: -23 },
      audiobook: { mode: 'custom', standardLufs: -23, customLufs: -18 },
      maxCutDb: 20,
    });
    store.dispatch(setLoudnessTarget({ category: 'audiobook', settings: { mode: 'auto' } }));
    expect(selectNormalisationOptions(store.getState()).audiobook).toEqual({ mode: 'auto', standardLufs: -23, customLufs: -18 });
  });
});

describe('full volume button setting', () => {
  it('is off by default, also for persisted state that predates it', () => {
    const store = makeStore();
    expect(selectFullVolumeButtonEnabled(store.getState())).toBe(false);
    expect(selectFullVolumeButtonEnabled({ settingsReducer: {} } as never)).toBe(false);
    store.dispatch(setFullVolumeButtonEnabled(true));
    expect(selectFullVolumeButtonEnabled(store.getState())).toBe(true);
  });
});
