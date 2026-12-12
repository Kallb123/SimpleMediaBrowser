import reducer, {
  recordLibraryAnalysisTimings,
  selectLibraryAnalysis,
  selectLibraryAnalysisDevice,
  setLibraryAnalysisDevice,
  selectLibraryAnalysisEnabled,
  selectLibraryAnalysisTimings,
  setLibraryAnalysis,
} from '../settingsReducer';
import type { RootState } from '../store';

const init = () => reducer(undefined, { type: '@@INIT' });
const root = (settingsReducer: unknown) => ({ settingsReducer }) as unknown as RootState;

describe('library analysis settings', () => {
  it('starts with both parts off and no timings', () => {
    const state = init();
    expect(selectLibraryAnalysis(root(state))).toEqual({ compatibility: false, normalisation: false });
    expect(selectLibraryAnalysisEnabled(root(state))).toBe(false);
    expect(selectLibraryAnalysisTimings(root(state))).toBeNull();
  });

  it('defaults for persisted state that predates the fields', () => {
    expect(selectLibraryAnalysis(root({}))).toEqual({ compatibility: false, normalisation: false });
    expect(selectLibraryAnalysisTimings(root({}))).toBeNull();
  });

  it('switches parts independently', () => {
    let state = reducer(init(), setLibraryAnalysis({ compatibility: true }));
    expect(selectLibraryAnalysis(root(state))).toEqual({ compatibility: true, normalisation: false });
    expect(selectLibraryAnalysisEnabled(root(state))).toBe(true);
    state = reducer(state, setLibraryAnalysis({ normalisation: true, compatibility: false }));
    expect(selectLibraryAnalysis(root(state))).toEqual({ compatibility: false, normalisation: true });
  });

  it('folds timing samples into the per-device averages', () => {
    let state = reducer(init(), recordLibraryAnalysisTimings({ deviceProfile: 'dev', samples: [{ stage: 'probe', ms: 800 }, { stage: 'probe', ms: 1200 }] }));
    expect(selectLibraryAnalysisTimings(root(state))).toEqual({ deviceProfile: 'dev', stages: { probe: { count: 2, avgMs: 1000 } } });
    state = reducer(state, recordLibraryAnalysisTimings({ deviceProfile: 'other', samples: [{ stage: 'decode', ms: 3000 }] }));
    expect(selectLibraryAnalysisTimings(root(state))).toEqual({ deviceProfile: 'other', stages: { decode: { count: 1, avgMs: 3000 } } });
  });

  it('remembers the device the analysis service last saw', () => {
    expect(selectLibraryAnalysisDevice(root(init()))).toBeNull();
    const state = reducer(init(), setLibraryAnalysisDevice({ profileHash: 'abc', hdrTypes: ['hdr10'] }));
    expect(selectLibraryAnalysisDevice(root(state))).toEqual({ profileHash: 'abc', hdrTypes: ['hdr10'] });
  });
});
