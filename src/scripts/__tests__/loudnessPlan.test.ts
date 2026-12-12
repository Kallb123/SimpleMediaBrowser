import type { LoudnessResult } from '@modules/zibo-media-analysis';
import type { ILoudnessEntry, IMediaProbe, IPlaybackCheck } from '@/scripts/libraryAnalysis';
import type { IMediaObject } from '@/scripts/libraryUtils';
import {
  bookEntry,
  estimateLoudnessMeasurements,
  fileLoudness,
  groupMean,
  inheritedEntry,
  loudnessMeasurements,
  loudnessTrack,
  planLoudnessWork,
  probeSetOf,
  sampleWindows,
} from '@/scripts/loudnessPlan';
import type { LoudnessFile, LoudnessPlanInput } from '@/scripts/loudnessPlan';
import type { IMediaAudiobook, IMediaLibrary } from '@/store/libraryReducer';

const probe = (fingerprint = '1', durationSeconds = 1500): IMediaProbe => ({
  fingerprint, probedAt: 1, durationSeconds,
  tracks: [
    { index: 0, kind: 'video', kindIndex: 0, mimeType: 'video/avc', isDefault: true, isForced: false },
    { index: 1, kind: 'audio', kindIndex: 0, mimeType: 'audio/vnd.dts', isDefault: true, isForced: false, language: 'en' },
    { index: 2, kind: 'audio', kindIndex: 1, mimeType: 'audio/ac3', isDefault: false, isForced: false, language: 'de' },
  ],
});
const check = (deviceProfile = 'dev', dtsOk = true): IPlaybackCheck => ({
  deviceProfile, checkedAt: 1, support: { 0: 'handled', 1: dtsOk ? 'handled' : 'unsupported-subtype', 2: 'handled' },
});
const item = (parsedPath: string, extra: Partial<IMediaObject> = {}): IMediaObject => ({
  ids: { tvdb: null, imdb: null, tmdb: null }, episodeNumber: 0, title: parsedPath, filename: parsedPath,
  path: `content://${parsedPath}`, parsedPath, isDirectory: false, poster: '', ...extra,
});
const entry = (lufs: number, extra: Partial<ILoudnessEntry> = {}): ILoudnessEntry => ({
  lufs, peakDbfs: -2, spreadLu: 1, mode: 'sampled', track: 0, fingerprint: '1', measuredAt: 1, ...extra,
});
const season = (n: number): IMediaLibrary => ({
  Show: {
    seasons: { s01: { ids: { tvdb: null, imdb: null, tmdb: null }, seasonNumber: 1, episodes: Object.fromEntries(
      Array.from({ length: n }, (_, i) => [`e${i + 1}`, item(`e${i + 1}`, { episodeNumber: i + 1 })]),
    ) } },
  } as unknown as IMediaLibrary['x'],
});
const input = (extra: Partial<LoudnessPlanInput>, paths: string[] = []): LoudnessPlanInput => ({
  mediaLibrary: {}, movies: [], audiobooks: [], personal: [], watchProgress: {}, listenProgress: {},
  probes: Object.fromEntries(paths.map((p) => [p, probe()])),
  playbackChecks: Object.fromEntries(paths.map((p) => [p, check()])),
  loudness: {},
  ...extra,
} as LoudnessPlanInput);

describe('sampleWindows', () => {
  it('spreads 12 × 15 s windows over 5–95 %, or measures short tracks whole', () => {
    const w = sampleWindows(1000);
    expect(w).toHaveLength(12);
    expect(w[0]).toEqual({ startSeconds: 50, durationSeconds: 15 });
    expect(w[11].startSeconds + 15).toBeCloseTo(950);
    expect(sampleWindows(179)).toEqual([]);
    expect(sampleWindows(NaN)).toEqual([]);
  });
});

describe('loudnessTrack', () => {
  it('measures the track the player picks: remembered language if it plays, else its selection', () => {
    expect(loudnessTrack(probe(), check(), null)).toBe(0);
    expect(loudnessTrack(probe(), check(), 'de')).toBe(1);
    expect(loudnessTrack(probe(), check('dev', false), null)).toBe(1);
    expect(loudnessTrack(probe(), check('dev', false), 'en')).toBe(1);
    const silent = check();
    silent.support = { 0: 'handled', 1: 'unsupported-subtype', 2: 'unsupported-subtype' };
    expect(loudnessTrack(probe(), silent, null)).toBeUndefined();
  });
});

describe('planLoudnessWork', () => {
  it('plans films individually and skips current, unchecked, stale-device and failed ones', () => {
    const lib = input({
      movies: [item('a'), item('done'), item('stale'), item('unchecked'), item('failed'), item('changed')],
      loudness: { 'movie:done': entry(-20), 'movie:changed': entry(-20, { fingerprint: 'old' }) },
    }, ['a', 'done', 'stale', 'failed', 'changed']);
    lib.playbackChecks.stale = check('other');
    const jobs = planLoudnessWork(lib, 'dev', null, new Set(['failed']));
    expect(jobs.map((j) => (j.kind === 'item' ? j.itemKey : j.kind))).toEqual(['movie:a', 'movie:changed']);
  });

  it('skips files with a known playback error: they go to another app', () => {
    const lib = input({ movies: [item('nopicture'), item('failed'), item('ok')] }, ['nopicture', 'failed', 'ok']);
    lib.playbackChecks.nopicture = { ...check(), support: { ...check().support, 0: 'unsupported-subtype' } };
    lib.playbackChecks.failed = { ...check(), decodeTest: { videoTrack: 0, videoOk: false } };
    expect(planLoudnessWork(lib, 'dev', null).map((j) => j.kind === 'item' && j.itemKey)).toEqual(['movie:ok']);
  });

  it('re-measures when the remembered language picks another track', () => {
    const lib = input({ movies: [item('a')], loudness: { 'movie:a': entry(-20, { track: 0 }) } }, ['a']);
    expect(planLoudnessWork(lib, 'dev', null)).toEqual([]);
    expect(planLoudnessWork(lib, 'dev', 'de')).toHaveLength(1);
  });

  it('measures a short season episode by episode', () => {
    const jobs = planLoudnessWork(input({ mediaLibrary: season(3) }, ['e1', 'e2', 'e3']), 'dev', null);
    expect(jobs.map((j) => j.kind)).toEqual(['item', 'item', 'item']);
  });

  it('probes a season with first, middle and last, then inherits or measures each', () => {
    const paths = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'];
    const lib = input({ mediaLibrary: season(6) }, paths);
    const first = planLoudnessWork(lib, 'dev', null);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: 'group', groupKey: 'season:Show:s01' });
    expect(first[0].kind === 'group' && first[0].probeSet.map((m) => m.itemKey)).toEqual(['episode:e1', 'episode:e3', 'episode:e6']);

    lib.loudness = { 'episode:e1': entry(-23), 'episode:e3': entry(-24), 'episode:e6': entry(-22.6) };
    const uniform = planLoudnessWork(lib, 'dev', null);
    expect(uniform).toHaveLength(1);
    expect(uniform[0]).toMatchObject({ kind: 'inherit' });
    expect(uniform[0].kind === 'inherit' && uniform[0].members.map((m) => m.itemKey)).toEqual(['episode:e2', 'episode:e4', 'episode:e5']);
    expect(uniform[0].kind === 'inherit' && uniform[0].from.lufs).toBeCloseTo(-23.2);
    expect(loudnessMeasurements(uniform)).toBe(0);

    lib.loudness['episode:e6'] = entry(-30);
    expect(planLoudnessWork(lib, 'dev', null).map((j) => j.kind)).toEqual(['item', 'item', 'item']);
  });

  it('measures an audiobook from its first, middle and last parts', () => {
    const book = {
      ids: { itunes: null }, title: 'B', folderKey: 'bk', path: 'content://bk', poster: '',
      files: ['1.mp3', '2.mp3', '3.mp3', '4.mp3', 'cover.jpg'].map((f) => ({ filename: f, path: `content://bk/${f}`, parsedPath: `bk/${f}` })),
    } as IMediaAudiobook;
    const lib = input({ audiobooks: [book] }, ['bk/1.mp3', 'bk/2.mp3', 'bk/3.mp3', 'bk/4.mp3']);
    const jobs = planLoudnessWork(lib, 'dev', null);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].kind === 'book' && jobs[0].files.map((f) => f.parsedPath)).toEqual(['bk/1.mp3', 'bk/2.mp3', 'bk/4.mp3']);
    lib.loudness = { 'audiobook:bk': entry(-19, { fingerprint: '1|1|1', files: ['bk/1.mp3', 'bk/2.mp3', 'bk/4.mp3'] }) };
    expect(planLoudnessWork(lib, 'dev', null)).toEqual([]);
  });

  it('orders work like the rest of analysis: in progress first', () => {
    const lib = input({ movies: [item('a', { firstDetected: 2 }), item('b', { firstDetected: 1 })], watchProgress: { b: {} } }, ['a', 'b']);
    expect(planLoudnessWork(lib, 'dev', null).map((j) => j.kind === 'item' && j.itemKey)).toEqual(['movie:b', 'movie:a']);
  });
});

describe('estimateLoudnessMeasurements', () => {
  it('adds a rough count for items not checked yet', () => {
    const lib = input({ mediaLibrary: season(10), movies: [item('a'), item('b')] }, ['b']);
    // b is planned (1); a unprobed (1); the season unprobed (3, assuming uniform).
    expect(estimateLoudnessMeasurements(lib, 'dev', null)).toBe(5);
  });
});

describe('results and entries', () => {
  const result = (lufs: number | null, extra: Partial<LoudnessResult> = {}): LoudnessResult => ({
    ok: true, integratedLufs: lufs, truePeakDbtp: null, samplePeakDbfs: -1.5, loudnessRangeLu: 4, spreadLu: 0.8,
    analysedSeconds: 180, durationSeconds: 1500, mode: 'sampled', meter: 'ebur128', wallMs: 1, realtimeFactor: 8, ...extra,
  });
  const file = (parsedPath: string, track = 0): LoudnessFile => ({ parsedPath, uri: `content://${parsedPath}`, track, fingerprint: `fp-${parsedPath}` });

  it('keeps usable results only', () => {
    expect(fileLoudness(result(-23))).toEqual({ lufs: -23, peakDbfs: -1.5, spreadLu: 0.8, mode: 'sampled' });
    expect(fileLoudness(result(null))).toBeNull();
    expect(fileLoudness(result(-23, { ok: false }))).toBeNull();
    expect(fileLoudness(result(-60, { samplePeakDbfs: null }))!.peakDbfs).toBe(-120);
  });

  it('averages a group within tolerance, with the highest peak and spread', () => {
    const a = { lufs: -23, peakDbfs: -3, spreadLu: 1, mode: 'sampled' as const };
    const b = { lufs: -24, peakDbfs: -1, spreadLu: 2, mode: 'full' as const };
    expect(groupMean([a, b], 1.5)).toEqual({ lufs: -23.5, peakDbfs: -1, spreadLu: 2, mode: 'sampled' });
    expect(groupMean([a, { ...b, lufs: -25 }], 1.5)).toBeNull();
    expect(groupMean([a, undefined], 1.5)).toBeNull();
    expect(probeSetOf([1, 2, 3, 4, 5, 6, 7])).toEqual([1, 4, 7]);
  });

  it('builds book and inherited entries', () => {
    const files = [file('b/1'), file('b/2')];
    const book = bookEntry([{ lufs: -18, peakDbfs: -1, spreadLu: 1, mode: 'sampled' }, { lufs: -20, peakDbfs: -2, spreadLu: 3, mode: 'sampled' }], files, 5)!;
    expect(book).toEqual({ lufs: -19, peakDbfs: -1, spreadLu: 3, mode: 'sampled', track: 0, fingerprint: 'fp-b/1|fp-b/2', measuredAt: 5, files: ['b/1', 'b/2'] });
    expect(bookEntry([null, { lufs: -20, peakDbfs: -2, spreadLu: 3, mode: 'sampled' }], files, 5)).toBeNull();
    const inherited = inheritedEntry({ lufs: -23, peakDbfs: -1, spreadLu: 1, mode: 'sampled' }, file('e2', 1), 'season:S:s01', 5);
    expect(inherited).toEqual({ lufs: -23, peakDbfs: -1, spreadLu: 1, mode: 'group-inherited', track: 1, fingerprint: 'fp-e2', measuredAt: 5, groupKey: 'season:S:s01' });
  });
});
