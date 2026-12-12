import { configureStore } from '@reduxjs/toolkit';
import type { BackgroundWorkContent, DecodeTestOptions, DecodeTestResult, LoudnessOptions, LoudnessResult, ProbeResult, ProbeTrack } from '@modules/zibo-media-analysis';
import { BACKGROUND_LOUDNESS_BUDGET } from '@/scripts/loudnessPlan';
import { BACKGROUND_DECODE_BUDGET, LibraryAnalysisService, RECLAIM_RETRY_MS, decodeSummary } from '@/scripts/LibraryAnalysisService';
import type { AnalysisNative } from '@/scripts/LibraryAnalysisService';
import { setLibrarySink } from '@/scripts/librarySink';
import type { LibrarySink } from '@/scripts/librarySink';
import type { IMediaObject } from '@/scripts/libraryUtils';
import libraryReducer, { setAudiobooks, setMediaLibrary, setMovies, setPlaybackChecks } from '@/store/libraryReducer';
import type { IMediaAudiobook, IMediaLibrary } from '@/store/libraryReducer';
import scanReducer from '@/store/scanReducer';
import settingsReducer, { setLibraryAnalysis, setLibraryAnalysisScreenOff } from '@/store/settingsReducer';

jest.mock('@modules/zibo-media-analysis', () => ({ ZiboMediaAnalysis: null }));
jest.mock('@/scripts/Logger', () => ({
  logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const makeStore = () => configureStore({
  reducer: { libraryReducer, settingsReducer, scanReducer },
  middleware: (getDefault) => getDefault({ serializableCheck: false, immutableCheck: false }),
});

const movie = (name: string, firstDetected = 0): IMediaObject => ({
  ids: { tvdb: null, imdb: null, tmdb: null }, episodeNumber: 0, title: name, filename: `${name}.mkv`,
  path: `content://${name}.mkv`, parsedPath: `${name}.mkv`, isDirectory: false, poster: '', firstDetected,
});

const tracks: ProbeTrack[] = [
  { index: 0, kind: 'video', kindIndex: 0, mimeType: 'video/avc', isDefault: true, isForced: false },
  { index: 1, kind: 'audio', kindIndex: 0, mimeType: 'audio/ac3', isDefault: true, isForced: false },
  { index: 2, kind: 'audio', kindIndex: 1, mimeType: 'audio/mpeg-L2', isDefault: false, isForced: false },
];
const probeOk = (uri: string): ProbeResult => ({ ok: true, container: 'video/x-matroska', durationSeconds: 60, sizeBytes: uri.length, lastModifiedMs: 1, wallMs: 5, tracks });
const decodeOk = (): DecodeTestResult => ({
  audio: { ok: true, allZero: false, peak: 0.5, decodedSeconds: 2, wallMs: 100, realtimeFactor: 20 },
  video: { ok: true, frames: 25, decodedSeconds: 1, wallMs: 200, realtimeFactor: 3 },
  wallMs: 400,
});

/** A fake native module; each call is recorded, results come from the overridable functions. */
function fakeNative() {
  const calls: string[] = [];
  const decodeOptions: DecodeTestOptions[] = [];
  let profileHash = 'dev-a';
  const native = {
    calls,
    decodeOptions,
    setProfile(p: string) { profileHash = p; },
    probeImpl: async (uri: string): Promise<ProbeResult> => probeOk(uri),
    decodeImpl: async (_uri: string): Promise<DecodeTestResult> => decodeOk(),
    loudnessOptions: [] as LoudnessOptions[],
    lufsFor: (_uri: string): number | null => -23,
    statFor: (uri: string) => ({ sizeBytes: uri.length, lastModifiedMs: 1 }),
    supportFor: (t: { index: number }) => (t.index === 1 ? 'unsupported-subtype' : 'handled') as 'handled' | 'unsupported-subtype',
    keepScreenOn: [] as boolean[],
    cancelled: 0,
    /** What startBackgroundWork returns (false = the system refused the service). */
    holdAllowed: true,
    /** 'start …' / 'update …' / 'stop', in order. */
    background: [] as string[],
    stopListeners: [] as (() => void)[],
    api: null as unknown as AnalysisNative,
  };
  native.api = {
    deviceProfile: jest.fn(async () => ({ profileHash })) as unknown as AnalysisNative['deviceProfile'],
    probe: jest.fn(async (uri: string) => { calls.push(`probe ${uri}`); return native.probeImpl(uri); }),
    checkSupport: jest.fn(async (ts: ProbeTrack[]) => {
      calls.push('check');
      return { verdicts: ts.map((t) => ({ index: t.index, support: native.supportFor(t), supported: true })), wallMs: 1 };
    }),
    decodeTest: jest.fn(async (uri: string, opts: DecodeTestOptions) => { calls.push(`decode ${uri}`); decodeOptions.push(opts); return native.decodeImpl(uri); }),
    fileStat: jest.fn(async (uri: string) => native.statFor(uri)),
    measureLoudness: jest.fn(async (uri: string, opts: LoudnessOptions): Promise<LoudnessResult> => {
      calls.push(`loudness ${uri}`);
      native.loudnessOptions.push(opts);
      const lufs = native.lufsFor(uri);
      return {
        ok: true, integratedLufs: lufs, truePeakDbtp: null, samplePeakDbfs: -3, loudnessRangeLu: 5, spreadLu: 1,
        analysedSeconds: 180, durationSeconds: 60, mode: opts.windows?.length ? 'sampled' : 'full', meter: 'ebur128', wallMs: 10, realtimeFactor: 8,
      };
    }),
    cancel: jest.fn(() => { native.cancelled++; }),
    setKeepScreenOn: jest.fn((on: boolean) => { native.keepScreenOn.push(on); }),
    startBackgroundWork: jest.fn((c: BackgroundWorkContent) => { native.background.push(`start ${c.text}`); return native.holdAllowed; }),
    updateBackgroundWork: jest.fn((c: BackgroundWorkContent) => { native.background.push(`update ${c.text}`); }),
    stopBackgroundWork: jest.fn(() => { native.background.push('stop'); }),
    addListener: jest.fn((_event: 'onBackgroundWorkStop', listener: () => void) => {
      native.stopListeners.push(listener);
      return { remove: () => {} };
    }),
  };
  return native;
}

describe('LibraryAnalysisService', () => {
  let store: ReturnType<typeof makeStore>;
  let native: ReturnType<typeof fakeNative>;
  let service: LibraryAnalysisService;
  const lib = () => store.getState().libraryReducer;

  beforeEach(() => {
    store = makeStore();
    setLibrarySink(store as unknown as LibrarySink);
    native = fakeNative();
    service = new LibraryAnalysisService(native.api);
    store.dispatch(setLibraryAnalysis({ compatibility: true }));
  });

  afterEach(() => {
    service.stop();
    setLibrarySink(null);
    jest.useRealTimers();
  });

  it('does nothing while analysis is off or without the native module', async () => {
    store.dispatch(setMovies([movie('a')]));
    store.dispatch(setLibraryAnalysis({ compatibility: false }));
    await service.run();
    expect(native.calls).toEqual([]);
    expect(new LibraryAnalysisService(null).available).toBe(false);
    store.dispatch(setLibraryAnalysis({ compatibility: true }));
    await new LibraryAnalysisService(null).run();
    expect(lib().probes).toEqual({});
  });

  it('probes, checks and decode-tests every file, stage by stage, and records timings', async () => {
    store.dispatch(setMovies([movie('a', 1), movie('b', 2)]));
    await service.run();

    expect(native.calls).toEqual(['probe content://b.mkv', 'probe content://a.mkv', 'check', 'check', 'decode content://b.mkv', 'decode content://a.mkv']);
    expect(Object.keys(lib().probes).sort()).toEqual(['a.mkv', 'b.mkv']);
    expect(lib().probes['a.mkv'].fingerprint).toBe('15:1');
    // The AC-3 track is unsupported here, so the player (and the decode test) takes the MP2 one.
    expect(native.decodeOptions[0]).toEqual({ audioTrack: 1, videoTrack: 0 });
    expect(lib().playbackChecks['a.mkv']).toEqual({
      deviceProfile: 'dev-a', checkedAt: expect.any(Number),
      support: { 0: 'handled', 1: 'unsupported-subtype', 2: 'handled' },
      decodeTest: { audioTrack: 1, audioOk: true, videoTrack: 0, videoOk: true, videoSpeed: 3 },
    });
    const timings = store.getState().settingsReducer.libraryAnalysisTimings!;
    expect(timings.deviceProfile).toBe('dev-a');
    expect(Object.keys(timings.stages).sort()).toEqual(['check', 'decode', 'probe']);
    expect(timings.stages.probe!.count).toBe(2);
    expect(store.getState().scanReducer.analysisProgress.running).toBe(false);
    expect(service.isRunning).toBe(false);

    // Nothing left: a second run makes no native calls past the device profile.
    native.calls.length = 0;
    await service.run();
    expect(native.calls).toEqual([]);
  });

  it('with the screen-off setting off, keeps the screen on only for a foreground run', async () => {
    store.dispatch(setLibraryAnalysisScreenOff(false));
    store.dispatch(setMovies([movie('a')]));
    await service.run();
    expect(native.keepScreenOn).toEqual([]);
    store.dispatch(setMovies([movie('b')]));
    await service.run({ foreground: true });
    expect(native.keepScreenOn).toEqual([true, false]);
    expect(native.background).toEqual([]);
  });

  describe('screen off (M8)', () => {
    it('holds the device once a run has work, instead of keeping the screen on, and lets go at the end', async () => {
      store.dispatch(setMovies([movie('a')]));
      await service.run({ foreground: true });
      expect(native.keepScreenOn).toEqual([]);
      expect(native.background[0]).toMatch(/^start Reading files: 0 of 1/);
      expect(native.background[native.background.length - 1]).toBe('stop');
      expect(native.background.filter((b) => b.startsWith('start'))).toHaveLength(1);
      // A new stage updates the notification.
      expect(native.background).toContainEqual(expect.stringMatching(/^update Checking playback: 0 of 1/));
      expect(native.background).toContainEqual(expect.stringMatching(/^update Test-playing files: 0 of 1/));
    });

    it('holds the device for background runs too, but not for a run with nothing to do', async () => {
      store.dispatch(setMovies([movie('a')]));
      await service.run();
      expect(native.background[0]).toMatch(/^start /);
      native.background.length = 0;
      await service.run();
      expect(native.background).toEqual([]);
    });

    it('falls back to keeping the screen on when the system refuses the service (foreground runs only)', async () => {
      native.holdAllowed = false;
      store.dispatch(setMovies([movie('a')]));
      await service.run();
      expect(native.keepScreenOn).toEqual([]);
      store.dispatch(setMovies([movie('b')]));
      await service.run({ foreground: true });
      expect(native.keepScreenOn).toEqual([true, false]);
      // Asked once per run, then not again.
      expect(native.background.filter((b) => b.startsWith('start'))).toHaveLength(2);
      expect(native.background).not.toContain('stop');
    });

    it('stops the run when Stop is pressed in the notification', async () => {
      store.dispatch(setMovies([movie('a'), movie('b')]));
      native.probeImpl = async (uri) => {
        native.stopListeners.forEach((l) => l());
        return probeOk(uri);
      };
      await service.run({ foreground: true });
      expect(native.calls.filter((c) => c.startsWith('probe'))).toHaveLength(1);
      expect(native.calls.some((c) => c.startsWith('decode'))).toBe(false);
      expect(native.background[native.background.length - 1]).toBe('stop');
    });

    it('settles the headless task when the hold ends', async () => {
      await expect(service.whileHoldingDevice()).resolves.toBeUndefined();
      store.dispatch(setMovies([movie('a')]));
      let settled = false;
      native.decodeImpl = async () => {
        void service.whileHoldingDevice().then(() => { settled = true; });
        await Promise.resolve();
        expect(settled).toBe(false);
        return decodeOk();
      };
      await service.run();
      await Promise.resolve();
      expect(settled).toBe(true);
    });
  });

  it('decode-tests at most the budget in the background, everything in the foreground', async () => {
    const movies = Array.from({ length: BACKGROUND_DECODE_BUDGET + 3 }, (_, i) => movie(`m${i}`, i));
    store.dispatch(setMovies(movies));
    await service.run();
    expect(native.calls.filter((c) => c.startsWith('decode'))).toHaveLength(BACKGROUND_DECODE_BUDGET);
    expect(Object.keys(lib().playbackChecks)).toHaveLength(movies.length); // every file still checked
    native.calls.length = 0;
    await service.run({ foreground: true });
    expect(native.calls.filter((c) => c.startsWith('decode'))).toHaveLength(3);
  });

  it('retries a failed open but not a lasting failure', async () => {
    store.dispatch(setMovies([movie('locked'), movie('avi')]));
    native.probeImpl = async (uri) => uri.includes('locked')
      ? { ok: false, error: 'unreadable', tracks: [], wallMs: 1 }
      : { ok: false, error: 'unsupported-container', tracks: [], wallMs: 1 };
    await service.run();
    expect(lib().probes['avi.mkv'].error).toBe('unsupported-container');
    expect(native.calls.filter((c) => c.startsWith('decode') || c === 'check')).toEqual([]);
    native.calls.length = 0;
    await service.run();
    expect(native.calls).toEqual(['probe content://locked.mkv']);
  });

  it('records an empty decode test when the player has no track to try', async () => {
    store.dispatch(setMovies([movie('a')]));
    native.supportFor = () => 'unsupported-subtype';
    await service.run();
    expect(native.calls.some((c) => c.startsWith('decode'))).toBe(false);
    expect(lib().playbackChecks['a.mkv'].decodeTest).toEqual({});
  });

  it('stops at the next file when paused, and carries on after resume', async () => {
    jest.useFakeTimers();
    store.dispatch(setMovies([movie('a', 2), movie('b', 1)]));
    native.probeImpl = async (uri) => {
      if (uri.includes('a')) service.pause('playback');
      return probeOk(uri);
    };
    await service.run();
    expect(native.calls).toEqual(['probe content://a.mkv']);
    expect(native.cancelled).toBe(1);
    expect(Object.keys(lib().probes)).toEqual(['a.mkv']); // finished work is kept

    await service.run(); // still paused
    expect(native.calls).toHaveLength(1);

    native.probeImpl = async (uri) => probeOk(uri);
    service.resume('playback');
    await jest.runOnlyPendingTimersAsync();
    expect(native.calls).toContain('probe content://b.mkv');
    expect(lib().playbackChecks['b.mkv'].decodeTest).toBeDefined();
  });

  it('treats a cancelled native call as a stop', async () => {
    store.dispatch(setMovies([movie('a'), movie('b')]));
    native.probeImpl = async () => { throw Object.assign(new Error('cancelled'), { code: 'ERR_CANCELLED' }); };
    await service.run();
    expect(native.calls).toHaveLength(1);
    expect(lib().probes).toEqual({});
    expect(service.isRunning).toBe(false);
  });

  it('records nothing for a reclaimed decoder and retries later', async () => {
    jest.useFakeTimers();
    store.dispatch(setMovies([movie('a', 2), movie('b', 1)]));
    native.decodeImpl = async () => ({ ...decodeOk(), video: { ok: false, reclaimed: true, frames: 0, decodedSeconds: 0, wallMs: 1, realtimeFactor: 0 } });
    await service.run();
    expect(native.calls.filter((c) => c.startsWith('decode'))).toEqual(['decode content://a.mkv']);
    expect(lib().playbackChecks['a.mkv'].decodeTest).toBeUndefined();

    native.decodeImpl = async () => decodeOk();
    native.calls.length = 0;
    await jest.advanceTimersByTimeAsync(RECLAIM_RETRY_MS);
    expect(native.calls).toEqual(['decode content://a.mkv', 'decode content://b.mkv']);
    expect(lib().playbackChecks['a.mkv'].decodeTest?.videoOk).toBe(true);
  });

  it('drops verdicts from another device and checks again', async () => {
    store.dispatch(setMovies([movie('a')]));
    await service.run();
    expect(lib().playbackChecks['a.mkv'].deviceProfile).toBe('dev-a');

    native.setProfile('dev-b');
    const fresh = new LibraryAnalysisService(native.api);
    native.calls.length = 0;
    await fresh.run();
    expect(native.calls).toEqual(['check', 'decode content://a.mkv']); // no re-probe: facts are device-independent
    expect(lib().playbackChecks['a.mkv'].deviceProfile).toBe('dev-b');
  });

  it('only decode-tests files checked on this device', async () => {
    store.dispatch(setMovies([movie('a')]));
    store.dispatch(setPlaybackChecks({ 'a.mkv': { deviceProfile: 'dev-a', checkedAt: 1, support: { 0: 'handled' } } }));
    native.api.checkSupport = jest.fn(async () => { throw new Error('boom'); });
    await service.run();
    // The stored check is current, so no check runs; the decode test still uses it.
    expect(native.calls).toEqual(['probe content://a.mkv', 'decode content://a.mkv']);
  });

  it('starts after a scan ends, never during one', () => {
    jest.useFakeTimers();
    const run = jest.spyOn(service, 'run').mockResolvedValue();
    service.onScanningChanged(true);
    jest.runOnlyPendingTimers();
    expect(run).not.toHaveBeenCalled();
    service.onScanningChanged(false);
    jest.runOnlyPendingTimers();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('decodeSummary', () => {
  it('stores what passed, and leaves an inconclusive video undecided', () => {
    expect(decodeSummary(decodeOk(), 0, 0)).toEqual({ audioTrack: 0, audioOk: true, videoTrack: 0, videoOk: true, videoSpeed: 3 });
    const silent: DecodeTestResult = { ...decodeOk(), audio: { ...decodeOk().audio!, allZero: true } };
    expect(decodeSummary(silent, 1, undefined)).toEqual({ audioTrack: 1, audioOk: false });
    const slow: DecodeTestResult = { video: { ok: false, inconclusive: true, frames: 2, decodedSeconds: 0.1, wallMs: 9000, realtimeFactor: 0.01 }, wallMs: 9000 };
    expect(decodeSummary(slow, undefined, 0)).toEqual({ videoTrack: 0 });
  });
});

describe('LibraryAnalysisService loudness (M5)', () => {
  let store: ReturnType<typeof makeStore>;
  let native: ReturnType<typeof fakeNative>;
  let service: LibraryAnalysisService;
  const lib = () => store.getState().libraryReducer;
  const episode = (n: number) => ({ ...movie(`show/s1/e${n}`), episodeNumber: n });
  const season = (count: number): IMediaLibrary => ({
    Show: {
      seasons: { s01: { ids: { tvdb: null, imdb: null, tmdb: null }, seasonNumber: 1, episodes: Object.fromEntries(Array.from({ length: count }, (_, i) => [`e${i + 1}`, episode(i + 1)])) } },
    } as unknown as IMediaLibrary['x'],
  });

  beforeEach(() => {
    store = makeStore();
    setLibrarySink(store as unknown as LibrarySink);
    native = fakeNative();
    service = new LibraryAnalysisService(native.api);
    store.dispatch(setLibraryAnalysis({ normalisation: true }));
  });

  afterEach(() => {
    service.stop();
    setLibrarySink(null);
  });

  it('measures a film on the track the player picks, without decode tests while compatibility is off', async () => {
    store.dispatch(setMovies([movie('a')]));
    await service.run();
    expect(native.calls).toEqual(['probe content://a.mkv', 'check', 'loudness content://a.mkv']);
    // 60 s is shorter than the 3-minute sample, so it is measured whole.
    expect(native.loudnessOptions[0]).toEqual({ audioTrack: 1, windows: [] });
    expect(lib().loudness['movie:a.mkv']).toMatchObject({ lufs: -23, peakDbfs: -3, mode: 'full', track: 1, files: ['a.mkv'] });
  });

  it('inherits a uniform season from its probe set, in the same run', async () => {
    store.dispatch(setMediaLibrary(season(7)));
    native.lufsFor = (uri) => (uri.includes('e1.') ? -22.5 : uri.includes('e4.') ? -23 : -23.5);
    await service.run();
    expect(native.calls.filter((c) => c.startsWith('loudness'))).toEqual([
      'loudness content://show/s1/e1.mkv', 'loudness content://show/s1/e4.mkv', 'loudness content://show/s1/e7.mkv',
    ]);
    expect(lib().loudness['episode:show/s1/e2.mkv']).toMatchObject({ mode: 'group-inherited', lufs: -23, groupKey: 'season:Show:s01' });
    expect(Object.keys(lib().loudness)).toHaveLength(7);
  });

  it('measures each episode when the probe set differs too much', async () => {
    store.dispatch(setMediaLibrary(season(5)));
    native.lufsFor = (uri) => (uri.includes('e5.') ? -30 : -23);
    await service.run({ foreground: true });
    expect(native.calls.filter((c) => c.startsWith('loudness'))).toHaveLength(5);
    expect(Object.values(lib().loudness).every((e) => e.mode !== 'group-inherited')).toBe(true);
  });

  it('measures an audiobook as the mean of its first, middle and last parts', async () => {
    const book = {
      ids: { itunes: null }, title: 'Book', folderKey: 'bk', path: 'content://bk', poster: '',
      files: [1, 2, 3, 4, 5].map((n) => ({ filename: `${n}.mp3`, path: `content://bk/${n}.mp3`, parsedPath: `bk/${n}.mp3` })),
    } as IMediaAudiobook;
    store.dispatch(setAudiobooks([book]));
    native.lufsFor = (uri) => (uri.endsWith('1.mp3') ? -18 : -20);
    await service.run();
    expect(native.calls.filter((c) => c.startsWith('loudness'))).toEqual(['loudness content://bk/1.mp3', 'loudness content://bk/3.mp3', 'loudness content://bk/5.mp3']);
    expect(lib().loudness['audiobook:bk']).toMatchObject({ files: ['bk/1.mp3', 'bk/3.mp3', 'bk/5.mp3'] });
    expect(lib().loudness['audiobook:bk'].lufs).toBeCloseTo(-58 / 3);
  });

  it('stops after the background budget and finishes in the foreground', async () => {
    store.dispatch(setMovies(Array.from({ length: BACKGROUND_LOUDNESS_BUDGET + 2 }, (_, i) => movie(`m${i}`))));
    await service.run();
    expect(native.calls.filter((c) => c.startsWith('loudness'))).toHaveLength(BACKGROUND_LOUDNESS_BUDGET);
    native.calls.length = 0;
    await service.run({ foreground: true });
    expect(native.calls.filter((c) => c.startsWith('loudness'))).toHaveLength(2);
  });

  it('does not retry a silent file this session', async () => {
    store.dispatch(setMovies([movie('quiet')]));
    native.lufsFor = () => null;
    await service.run();
    expect(lib().loudness).toEqual({});
    native.calls.length = 0;
    await service.run();
    expect(native.calls).toEqual([]);
  });

  it('re-probes a file that changed instead of measuring it', async () => {
    store.dispatch(setMovies([movie('a')]));
    native.statFor = () => ({ sizeBytes: 999, lastModifiedMs: 2 });
    await service.run();
    expect(native.calls.filter((c) => c.startsWith('loudness'))).toEqual([]);
    expect(native.calls.filter((c) => c.startsWith('probe'))).toHaveLength(2);
  });

  it('decode-tests before measuring, and skips measuring a file that failed its test play', async () => {
    store.dispatch(setLibraryAnalysis({ compatibility: true }));
    store.dispatch(setMovies([movie('a', 2), movie('broken', 1)]));
    native.decodeImpl = async (uri) => (uri.includes('broken')
      ? { ...decodeOk(), video: { ok: false, frames: 0, decodedSeconds: 0, wallMs: 1, realtimeFactor: 0 } }
      : decodeOk());
    await service.run();
    expect(native.calls.filter((c) => !c.startsWith('probe') && c !== 'check')).toEqual([
      'decode content://a.mkv', 'decode content://broken.mkv', 'loudness content://a.mkv',
    ]);
    expect(native.decodeOptions[0]).toEqual({ audioTrack: 1, videoTrack: 0 });
    expect(Object.keys(lib().loudness)).toEqual(['movie:a.mkv']);
  });

});
