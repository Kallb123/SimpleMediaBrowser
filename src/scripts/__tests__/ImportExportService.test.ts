import { configureStore } from '@reduxjs/toolkit';
import libraryReducer, { hydrateLibrary, setListenProgress, setWatchProgress } from '@/store/libraryReducer';
import settingsReducer from '@/store/settingsReducer';
import { exportJson, importJson } from '@/scripts/ImportExportService';

// A store built from the real slice reducers stands in for `@/store/store`, which would
// create the redux-persist store.
const mockStore = configureStore({ reducer: { libraryReducer, settingsReducer } });
jest.mock('@/store/store', () => ({
  get store() {
    return mockStore;
  },
}));

let mockFileText = '';
let mockWritten = '';
jest.mock('expo-file-system', () => {
  class File {
    constructor(public uri: string = '') {}
    text() {
      return Promise.resolve(mockFileText);
    }
    write(content: string) {
      mockWritten = content;
    }
  }
  class Directory {
    uri = 'file:///export/';
    static pickDirectoryAsync() {
      return Promise.resolve(new Directory());
    }
    list() {
      return [];
    }
    createFile() {
      return new File('file:///export/out.json');
    }
  }
  return { File, Directory };
});
jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn(async () => ({ canceled: false, assets: [{ uri: 'file:///import.json' }] })),
}));
jest.mock('@/scripts/Logger', () => ({ logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const progress = (updatedAt: number, position = 10) => ({ partPath: 'b/1.mp3', position, duration: 600, updatedAt });
const watchProgress = (updatedAt: number, position = 10) => ({ position, duration: 5400, updatedAt });
const importFile = (body: object) => {
  mockFileText = JSON.stringify({ smbVersion: 1, exportedAt: '2026-01-01T00:00:00.000Z', ...body });
  return importJson();
};
const current = () => mockStore.getState().libraryReducer.listenProgress;
const currentWatch = () => mockStore.getState().libraryReducer.watchProgress;

describe('importJson listenProgress', () => {
  beforeEach(() => {
    mockStore.dispatch(hydrateLibrary({ mediaLibrary: {}, movies: [], audiobooks: [], personal: [], personalFolderPosters: {}, mediaOverrides: {}, thumbnails: {}, watched: {}, listenProgress: {}, watchProgress: {}, fileDurations: {}, probes: {}, playbackChecks: {}, loudness: {} }));
    mockStore.dispatch(setListenProgress({ folderKey: 'existing', progress: progress(500, 99) }));
    mockStore.dispatch(setWatchProgress({ key: 'm/existing.mkv', progress: watchProgress(500, 99) }));
  });

  it('merges valid entries and reports the section as applied', async () => {
    const { applied } = await importFile({ listenProgress: { fresh: progress(100, 5) } });
    expect(applied).toContain('listenProgress');
    expect(current().fresh).toEqual(progress(100, 5));
    expect(current().existing).toEqual(progress(500, 99));
  });

  it('keeps whichever side has the later updatedAt', async () => {
    await importFile({ listenProgress: { existing: progress(100, 1), other: progress(100, 2) } });
    expect(current().existing).toEqual(progress(500, 99));
    await importFile({ listenProgress: { existing: progress(900, 7) } });
    expect(current().existing).toEqual(progress(900, 7));
  });

  it('drops malformed entries', async () => {
    await importFile({
      listenProgress: {
        noPath: { position: 1, duration: 2, updatedAt: 3 },
        badPath: { partPath: 5, position: 1, duration: 2, updatedAt: 3 },
        stringPosition: { partPath: 'p', position: '1', duration: 2, updatedAt: 3 },
        nullDuration: { partPath: 'p', position: 1, duration: null, updatedAt: 3 },
        missingTime: { partPath: 'p', position: 1, duration: 2 },
        notObject: 'x',
        isNull: null,
        good: progress(10, 3),
      },
    });
    expect(Object.keys(current()).sort()).toEqual(['existing', 'good']);
  });

  it('ignores a non-object section and leaves progress alone', async () => {
    const { applied } = await importFile({ listenProgress: [progress(1)] });
    expect(applied).not.toContain('listenProgress');
    expect(Object.keys(current())).toEqual(['existing']);
  });

  it('is not touched by a file without the section', async () => {
    const { applied } = await importFile({ watched: { 'a/1.mkv': 1 } });
    expect(applied).toEqual(['watched']);
    expect(Object.keys(current())).toEqual(['existing']);
  });

  it('merges valid watchProgress entries and reports the section as applied', async () => {
    const { applied } = await importFile({ watchProgress: { 'm/fresh.mkv': watchProgress(100, 5) } });
    expect(applied).toContain('watchProgress');
    expect(currentWatch()['m/fresh.mkv']).toEqual(watchProgress(100, 5));
    expect(currentWatch()['m/existing.mkv']).toEqual(watchProgress(500, 99));
  });

  it('keeps whichever watchProgress side has the later updatedAt', async () => {
    await importFile({ watchProgress: { 'm/existing.mkv': watchProgress(100, 1) } });
    expect(currentWatch()['m/existing.mkv']).toEqual(watchProgress(500, 99));
    await importFile({ watchProgress: { 'm/existing.mkv': watchProgress(900, 7) } });
    expect(currentWatch()['m/existing.mkv']).toEqual(watchProgress(900, 7));
  });

  it('drops malformed or negative watchProgress entries and strips extra fields', async () => {
    await importFile({
      watchProgress: {
        stringPosition: { position: '1', duration: 2, updatedAt: 3 },
        nullDuration: { position: 1, duration: null, updatedAt: 3 },
        missingTime: { position: 1, duration: 2 },
        negativePosition: { position: -1, duration: 2, updatedAt: 3 },
        infinite: { position: Infinity, duration: 2, updatedAt: 3 },
        notObject: 'x',
        isNull: null,
        good: { position: 3, duration: 0, updatedAt: 10, extra: 'x' },
      },
    });
    expect(Object.keys(currentWatch()).sort()).toEqual(['good', 'm/existing.mkv']);
    expect(currentWatch().good).toEqual({ position: 3, duration: 0, updatedAt: 10 });
  });

  it('ignores a non-object watchProgress section', async () => {
    const { applied } = await importFile({ watchProgress: [watchProgress(1)] });
    expect(applied).not.toContain('watchProgress');
    expect(Object.keys(currentWatch())).toEqual(['m/existing.mkv']);
  });

  it('imports the videoPlayer setting, rejecting unknown values', async () => {
    await importFile({ settings: { videoPlayer: 'external' } });
    expect(mockStore.getState().settingsReducer.videoPlayer).toBe('external');
    await importFile({ settings: { videoPlayer: 'bogus' } });
    expect(mockStore.getState().settingsReducer.videoPlayer).toBe('external');
  });

  it('imports the audiobookPlayer setting, rejecting unknown values', async () => {
    await importFile({ settings: { audiobookPlayer: 'external' } });
    expect(mockStore.getState().settingsReducer.audiobookPlayer).toBe('external');
    await importFile({ settings: { audiobookPlayer: 'bogus' } });
    expect(mockStore.getState().settingsReducer.audiobookPlayer).toBe('external');
  });

  it('imports the audiobook speed and rewind settings, ignoring non-numbers and clamping', async () => {
    await importFile({ settings: { audiobookPlaybackRate: 1.5, audiobookRewindSeconds: 30 } });
    expect(mockStore.getState().settingsReducer.audiobookPlaybackRate).toBe(1.5);
    expect(mockStore.getState().settingsReducer.audiobookRewindSeconds).toBe(30);
    await importFile({ settings: { audiobookPlaybackRate: '2', audiobookRewindSeconds: null } });
    expect(mockStore.getState().settingsReducer.audiobookPlaybackRate).toBe(1.5);
    expect(mockStore.getState().settingsReducer.audiobookRewindSeconds).toBe(30);
    await importFile({ settings: { audiobookPlaybackRate: 9, audiobookRewindSeconds: 1000 } });
    expect(mockStore.getState().settingsReducer.audiobookPlaybackRate).toBe(2);
    expect(mockStore.getState().settingsReducer.audiobookRewindSeconds).toBe(300);
  });

  it('imports the preferred video languages, ignoring non-strings and empty strings', async () => {
    await importFile({ settings: { videoSubtitleLanguage: 'off', videoAudioLanguage: 'ja' } });
    expect(mockStore.getState().settingsReducer.videoSubtitleLanguage).toBe('off');
    expect(mockStore.getState().settingsReducer.videoAudioLanguage).toBe('ja');
    await importFile({ settings: { videoSubtitleLanguage: 5, videoAudioLanguage: '' } });
    expect(mockStore.getState().settingsReducer.videoSubtitleLanguage).toBe('off');
    expect(mockStore.getState().settingsReducer.videoAudioLanguage).toBe('ja');
    await importFile({ settings: { videoSubtitleLanguage: null } });
    expect(mockStore.getState().settingsReducer.videoSubtitleLanguage).toBeNull();
  });
});

describe('video feature and sidebar sort settings', () => {
  const settings = () => mockStore.getState().settingsReducer;

  it('imports the video feature toggles, ignoring non-booleans', async () => {
    await importFile({ settings: { videoShowProgressBar: false, videoTrackPickerEnabled: false, videoSpeedControlEnabled: false, videoExternalAppButtonEnabled: false, showSidebarSort: true } });
    expect(settings().videoShowProgressBar).toBe(false);
    expect(settings().videoTrackPickerEnabled).toBe(false);
    expect(settings().videoSpeedControlEnabled).toBe(false);
    expect(settings().videoExternalAppButtonEnabled).toBe(false);
    expect(settings().showSidebarSort).toBe(true);
    await importFile({ settings: { videoShowProgressBar: 'true', videoTrackPickerEnabled: 1, videoSpeedControlEnabled: null, videoExternalAppButtonEnabled: 'yes', showSidebarSort: 'no' } });
    expect(settings().videoShowProgressBar).toBe(false);
    expect(settings().videoTrackPickerEnabled).toBe(false);
    expect(settings().videoSpeedControlEnabled).toBe(false);
    expect(settings().videoExternalAppButtonEnabled).toBe(false);
    expect(settings().showSidebarSort).toBe(true);
  });

  it('imports the video playback rate, clamping and ignoring non-finite values', async () => {
    await importFile({ settings: { videoPlaybackRate: 1.5 } });
    expect(settings().videoPlaybackRate).toBe(1.5);
    await importFile({ settings: { videoPlaybackRate: '2' } });
    expect(settings().videoPlaybackRate).toBe(1.5);
    await importFile({ settings: { videoPlaybackRate: null } });
    expect(settings().videoPlaybackRate).toBe(1.5);
    await importFile({ settings: { videoPlaybackRate: 9 } });
    expect(settings().videoPlaybackRate).toBe(2);
    await importFile({ settings: { videoPlaybackRate: 0.1 } });
    expect(settings().videoPlaybackRate).toBe(0.5);
  });

  it('imports the auto-play-next mode, rejecting unknown values', async () => {
    await importFile({ settings: { videoAutoPlayNext: 'countdown' } });
    expect(settings().videoAutoPlayNext).toBe('countdown');
    await importFile({ settings: { videoAutoPlayNext: 'bogus' } });
    expect(settings().videoAutoPlayNext).toBe('countdown');
    await importFile({ settings: { videoAutoPlayNext: 'off' } });
    expect(settings().videoAutoPlayNext).toBe('off');
    await importFile({ settings: { videoAutoPlayNext: 3 } });
    expect(settings().videoAutoPlayNext).toBe('off');
  });

  it('imports the default page, accepting personal and rejecting unknown values', async () => {
    await importFile({ settings: { defaultPage: 'personal' } });
    expect(settings().defaultPage).toBe('personal');
    await importFile({ settings: { defaultPage: 'podcasts' } });
    expect(settings().defaultPage).toBe('personal');
    await importFile({ settings: { defaultPage: 'home' } });
    expect(settings().defaultPage).toBe('home');
  });

  it('imports the Personal layout, rejecting unknown values, and exports it', async () => {
    await importFile({ settings: { personalLayout: 'flat' } });
    expect(settings().personalLayout).toBe('flat');
    await importFile({ settings: { personalLayout: 'tree' } });
    expect(settings().personalLayout).toBe('flat');
    await exportJson({ includeSettings: true, includeOverrides: false, includeWatched: false, includeMatches: false });
    expect(JSON.parse(mockWritten).settings.personalLayout).toBe('flat');
    await importFile({ settings: { personalLayout: 'folders' } });
    expect(settings().personalLayout).toBe('folders');
  });

  it('imports personal in the bedtime allowed types and ignores unknown types', async () => {
    await importFile({ settings: { bedtimeAllowedTypes: ['audiobook', 'personal', 'podcast'] } });
    expect(settings().bedtimeAllowedTypes).toEqual(['audiobook', 'personal']);
  });

  it('imports bedtime slots, filtering invalid entries and normalising times', async () => {
    await importFile({
      settings: {
        bedtimeSlots: [
          { days: [3, 1, 2], start: '7:00', end: '19:30' },
          { days: [4, 5], start: '25:00', end: '07:00' },
          { days: [], start: '19:00', end: '07:00' },
          { days: [6, 0, 8], start: '21:00', end: '07:00' },
          'junk',
        ],
      },
    });
    expect(settings().bedtimeSlots).toEqual([
      { days: [1, 2, 3], start: '07:00', end: '19:30' },
      { days: [0, 6], start: '21:00', end: '07:00' },
    ]);
  });

  it('leaves the bedtime slots alone when none of the imported ones are valid', async () => {
    await importFile({ settings: { bedtimeSlots: [{ days: [1], start: '19:00', end: '07:00' }] } });
    await importFile({ settings: { bedtimeSlots: [{ days: [], start: '20:00', end: '06:00' }, 5] } });
    await importFile({ settings: { bedtimeSlots: 'nope' } });
    expect(settings().bedtimeSlots).toEqual([{ days: [1], start: '19:00', end: '07:00' }]);
  });

  it('turns a legacy bedtimeStart/bedtimeEnd pair into one every-day slot', async () => {
    await importFile({ settings: { bedtimeStart: '20:30', bedtimeEnd: '6:15' } });
    expect(settings().bedtimeSlots).toEqual([{ days: [0, 1, 2, 3, 4, 5, 6], start: '20:30', end: '06:15' }]);
  });

  it('ignores legacy bedtime times unless both are valid, and prefers bedtimeSlots', async () => {
    await importFile({ settings: { bedtimeSlots: [{ days: [2], start: '22:00', end: '06:00' }] } });
    await importFile({ settings: { bedtimeStart: '20:30' } });
    await importFile({ settings: { bedtimeStart: '20:30', bedtimeEnd: 'late' } });
    expect(settings().bedtimeSlots).toEqual([{ days: [2], start: '22:00', end: '06:00' }]);
    await importFile({
      settings: { bedtimeSlots: [{ days: [4], start: '21:00', end: '05:00' }], bedtimeStart: '20:30', bedtimeEnd: '06:15' },
    });
    expect(settings().bedtimeSlots).toEqual([{ days: [4], start: '21:00', end: '05:00' }]);
  });

  it('exports bedtimeSlots instead of the legacy start/end', async () => {
    await importFile({ settings: { bedtimeSlots: [{ days: [1, 2, 3], start: '19:00', end: '07:00' }, { days: [0, 6], start: '21:00', end: '07:00' }] } });
    await exportJson({ includeSettings: true, includeOverrides: false, includeWatched: false, includeMatches: false });
    const exported = JSON.parse(mockWritten).settings;
    expect(exported.bedtimeSlots).toEqual([
      { days: [1, 2, 3], start: '19:00', end: '07:00' },
      { days: [0, 6], start: '21:00', end: '07:00' },
    ]);
    expect(exported).not.toHaveProperty('bedtimeStart');
    expect(exported).not.toHaveProperty('bedtimeEnd');
  });

  it('imports the sort order, rejecting unknown values', async () => {
    await importFile({ settings: { sortOrder: 'recentlyAdded' } });
    expect(settings().sortOrder).toBe('recentlyAdded');
    await importFile({ settings: { sortOrder: 'random' } });
    expect(settings().sortOrder).toBe('recentlyAdded');
    await importFile({ settings: { sortOrder: 7 } });
    expect(settings().sortOrder).toBe('recentlyAdded');
  });

  it('round-trips the new settings through an export', async () => {
    await importFile({
      settings: {
        sortOrder: 'lastOpened',
        showSidebarSort: true,
        videoShowProgressBar: false,
        videoTrackPickerEnabled: false,
        videoSpeedControlEnabled: false,
        videoExternalAppButtonEnabled: false,
        videoPlaybackRate: 1.25,
        videoAutoPlayNext: 'countdown',
      },
    });
    await exportJson({ includeSettings: true, includeOverrides: false, includeWatched: false, includeMatches: false });
    const exported = JSON.parse(mockWritten).settings;
    expect(exported).toMatchObject({
      sortOrder: 'lastOpened',
      showSidebarSort: true,
      videoShowProgressBar: false,
      videoTrackPickerEnabled: false,
      videoSpeedControlEnabled: false,
      videoExternalAppButtonEnabled: false,
      videoPlaybackRate: 1.25,
      videoAutoPlayNext: 'countdown',
    });

    // Change everything, then re-import the exported file to restore it.
    await importFile({
      settings: {
        sortOrder: 'alphabetical',
        showSidebarSort: false,
        videoShowProgressBar: true,
        videoTrackPickerEnabled: true,
        videoSpeedControlEnabled: true,
        videoExternalAppButtonEnabled: true,
        videoPlaybackRate: 1,
        videoAutoPlayNext: 'off',
      },
    });
    await importFile({ settings: exported });
    expect(settings()).toMatchObject({
      sortOrder: 'lastOpened',
      showSidebarSort: true,
      videoShowProgressBar: false,
      videoTrackPickerEnabled: false,
      videoSpeedControlEnabled: false,
      videoPlaybackRate: 1.25,
      videoAutoPlayNext: 'countdown',
    });
  });
});

describe('library analysis export / import', () => {
  const probe = (probedAt: number, fingerprint = '100:1') => ({
    fingerprint,
    probedAt,
    container: 'video/x-matroska',
    tracks: [{ index: 0, kind: 'audio', kindIndex: 0, mimeType: 'audio/ac3', isDefault: true, isForced: false }],
  });
  const loud = (measuredAt: number, lufs = -23) => ({ lufs, peakDbfs: -1, spreadLu: 1, mode: 'sampled', track: 0, fingerprint: '100:1', measuredAt });
  const check = { deviceProfile: 'dev-a', checkedAt: 1, support: { 0: 'unsupported-subtype' } };
  const lib = () => mockStore.getState().libraryReducer;
  const EMPTY = { mediaLibrary: {}, movies: [], audiobooks: [], personal: [], personalFolderPosters: {}, mediaOverrides: {}, thumbnails: {}, watched: {}, listenProgress: {}, watchProgress: {}, fileDurations: {}, probes: {}, playbackChecks: {}, loudness: {} };

  beforeEach(() => {
    mockStore.dispatch(hydrateLibrary({ ...EMPTY, probes: { 'm/a.mkv': probe(10) } as any, playbackChecks: { 'm/a.mkv': check } as any, loudness: { 'movie:m/a.mkv': loud(10) } as any }));
  });

  it('exports probes and loudness but never playback checks, and only when asked', async () => {
    await exportJson({ includeSettings: false, includeOverrides: false, includeWatched: false, includeMatches: false, includeAnalysis: true });
    const exported = JSON.parse(mockWritten);
    expect(exported.probes).toEqual({ 'm/a.mkv': probe(10) });
    expect(exported.loudness).toEqual({ 'movie:m/a.mkv': loud(10) });
    expect(exported).not.toHaveProperty('playbackChecks');

    await exportJson({ includeSettings: true, includeOverrides: false, includeWatched: false, includeMatches: false });
    expect(JSON.parse(mockWritten)).not.toHaveProperty('probes');
  });

  it('round-trips onto another device: facts come back, checks do not', async () => {
    await exportJson({ includeSettings: false, includeOverrides: false, includeWatched: false, includeMatches: false, includeAnalysis: true });
    const file = JSON.parse(mockWritten);
    mockStore.dispatch(hydrateLibrary(EMPTY));
    mockFileText = JSON.stringify(file);
    const { applied } = await importJson();
    expect(applied).toContain('analysis');
    expect(lib().probes).toEqual({ 'm/a.mkv': probe(10) });
    expect(lib().loudness).toEqual({ 'movie:m/a.mkv': loud(10) });
    expect(lib().playbackChecks).toEqual({});
  });

  it('keeps the newer entry per key, and drops the check of a file whose newer probe has another fingerprint', async () => {
    await importFile({
      probes: { 'm/a.mkv': probe(20, '200:2'), 'm/b.mkv': probe(5) },
      loudness: { 'movie:m/a.mkv': loud(5, -30) },
    });
    expect(lib().probes['m/a.mkv']).toEqual(probe(20, '200:2'));
    expect(lib().probes['m/b.mkv']).toEqual(probe(5));
    expect(lib().playbackChecks).toEqual({});
    expect(lib().loudness['movie:m/a.mkv'].lufs).toBe(-23);

    mockStore.dispatch(hydrateLibrary({ ...EMPTY, probes: { 'm/a.mkv': probe(10) } as any, playbackChecks: { 'm/a.mkv': check } as any }));
    await importFile({ probes: { 'm/a.mkv': probe(5, '200:2') } });
    expect(lib().probes['m/a.mkv']).toEqual(probe(10));
    expect(lib().playbackChecks['m/a.mkv']).toEqual(check);
  });

  it('skips malformed entries and ignores a file without the sections', async () => {
    await importFile({
      probes: { good: probe(30), noTracks: { fingerprint: '', probedAt: 1 }, badError: { ...probe(30), error: 'timeout' }, nul: null },
      loudness: { bad: { lufs: 'loud' }, alsoBad: { ...loud(30), mode: 'guess' } },
    });
    expect(Object.keys(lib().probes).sort()).toEqual(['good', 'm/a.mkv']);
    expect(Object.keys(lib().loudness)).toEqual(['movie:m/a.mkv']);

    const { applied } = await importFile({ watched: {} });
    expect(applied).not.toContain('analysis');
  });
});
