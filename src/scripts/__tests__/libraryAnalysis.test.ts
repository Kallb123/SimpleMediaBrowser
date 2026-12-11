import type { ProbeResult } from '@modules/zibo-media-analysis';
import {
  fingerprintOf,
  isLoudnessEntry,
  isMediaProbe,
  retainKeys,
  toMediaProbe,
  DEFAULT_STAGE_MS,
  TIMING_WINDOW,
  estimateMs,
  formatEstimate,
  listAnalysisFiles,
  planAnalysisWork,
  recordStageTimings,
  stageMs,
  workCounts,
} from '@/scripts/libraryAnalysis';
import type { AnalysisFile, AnalysisLibraryState, IMediaProbe, IPlaybackCheck } from '@/scripts/libraryAnalysis';
import type { IMediaObject } from '@/scripts/libraryUtils';
import type { IMediaAudiobook } from '@/store/libraryReducer';
import { sidecarSubtitleNames } from '@/scripts/libraryUtils';

describe('fingerprintOf', () => {
  it('uses size and modification time, size alone, or nothing', () => {
    expect(fingerprintOf({ sizeBytes: 1024, lastModifiedMs: 1700000000000 })).toBe('1024:1700000000000');
    expect(fingerprintOf({ sizeBytes: 1024 })).toBe('1024');
    expect(fingerprintOf({ sizeBytes: 1024, lastModifiedMs: 0 })).toBe('1024');
    expect(fingerprintOf({ sizeBytes: 0 })).toBe('0');
    expect(fingerprintOf({ lastModifiedMs: 5 })).toBe('');
    expect(fingerprintOf({ sizeBytes: NaN })).toBe('');
    expect(fingerprintOf(null)).toBe('');
  });
});

describe('toMediaProbe', () => {
  const ok: ProbeResult = {
    ok: true, container: 'video/x-matroska', durationSeconds: 1491, sizeBytes: 900, lastModifiedMs: 42, wallMs: 980,
    tracks: [
      { index: 0, kind: 'video', kindIndex: 0, mimeType: 'video/avc', isDefault: true, isForced: false, width: 720, height: 576, frameRate: 25, colorTransfer: 'sdr' },
      { index: 1, kind: 'audio', kindIndex: 0, mimeType: 'audio/ac3', isDefault: true, isForced: false, channels: 2, sampleRate: 48000, language: 'en', codecs: undefined },
      { index: 2, kind: 'audio', kindIndex: 1, mimeType: 'audio/mpeg-L2', isDefault: false, isForced: false, channels: 2, ...({ extra: 'dropped' } as object) },
    ],
  };

  it('keeps the facts checkSupport needs and the fingerprint, drops timing and unknown fields', () => {
    const p = toMediaProbe(ok, 1000)!;
    expect(p).toEqual({
      fingerprint: '900:42', probedAt: 1000, container: 'video/x-matroska', durationSeconds: 1491,
      tracks: [
        { index: 0, kind: 'video', kindIndex: 0, mimeType: 'video/avc', isDefault: true, isForced: false, width: 720, height: 576, frameRate: 25, colorTransfer: 'sdr' },
        { index: 1, kind: 'audio', kindIndex: 0, mimeType: 'audio/ac3', isDefault: true, isForced: false, channels: 2, sampleRate: 48000, language: 'en' },
        { index: 2, kind: 'audio', kindIndex: 1, mimeType: 'audio/mpeg-L2', isDefault: false, isForced: false, channels: 2 },
      ],
    });
    expect(isMediaProbe(p)).toBe(true);
  });

  it('stores lasting failures, not transient ones', () => {
    expect(toMediaProbe({ ok: false, error: 'unreadable', tracks: [], wallMs: 1, sizeBytes: 5 }, 7)).toEqual({ fingerprint: '5', probedAt: 7, error: 'unreadable', tracks: [] });
    expect(toMediaProbe({ ok: false, error: 'unsupported-container', container: 'video/x-msvideo', tracks: [], wallMs: 1 }, 7))
      .toEqual({ fingerprint: '', probedAt: 7, error: 'unsupported-container', container: 'video/x-msvideo', tracks: [] });
    expect(toMediaProbe({ ok: false, error: 'timeout', tracks: [], wallMs: 1 }, 7)).toBeNull();
    expect(toMediaProbe({ ok: false, error: 'other', tracks: [], wallMs: 1 }, 7)).toBeNull();
  });
});

describe('retainKeys', () => {
  it('returns the same object when nothing is dropped, a copy otherwise', () => {
    const map = { a: 1, b: 2 };
    expect(retainKeys(map, () => true)).toBe(map);
    const out = retainKeys(map, (k) => k === 'a');
    expect(out).toEqual({ a: 1 });
    expect(map).toEqual({ a: 1, b: 2 });
  });
});

describe('import validation', () => {
  it('accepts well-formed entries only', () => {
    expect(isMediaProbe({ fingerprint: '', probedAt: 1, tracks: [] })).toBe(true);
    expect(isMediaProbe({ fingerprint: '', probedAt: 1, tracks: [{ index: 0 }] })).toBe(false);
    expect(isMediaProbe({ fingerprint: 1, probedAt: 1, tracks: [] })).toBe(false);
    expect(isMediaProbe([])).toBe(false);
    const entry = { lufs: -23, peakDbfs: -1, spreadLu: 0, mode: 'full', track: 0, fingerprint: '', measuredAt: 1 };
    expect(isLoudnessEntry(entry)).toBe(true);
    expect(isLoudnessEntry({ ...entry, lufs: null })).toBe(false);
    expect(isLoudnessEntry({ ...entry, mode: 'x' })).toBe(false);
  });
});

describe('sidecarSubtitleNames', () => {
  it('matches subtitles named after the video, case-insensitively, with language and flag parts', () => {
    const siblings = ['Film.mkv', 'Other.mkv', 'film.srt', 'Film.en.srt', 'Film.en.forced.ass', 'Film 2.srt', 'Other.srt', 'Film.jpg', 'Film.nfo'];
    expect(sidecarSubtitleNames('Film.mkv', siblings)).toEqual(['film.srt', 'Film.en.srt', 'Film.en.forced.ass']);
    expect(sidecarSubtitleNames('Other.mkv', siblings)).toEqual(['Other.srt']);
  });

  it('takes every subtitle file when the video is the only one in its folder', () => {
    expect(sidecarSubtitleNames('movie.mp4', ['movie.mp4', 'English.srt', 'track.sub', 'track.idx', 'poster.jpg', '.hidden.srt']))
      .toEqual(['English.srt', 'track.sub', 'track.idx']);
  });

  it('is empty without subtitle files', () => {
    expect(sidecarSubtitleNames('a.mkv', ['a.mkv', 'b.mkv', 'a.jpg'])).toEqual([]);
  });
});

// ─── M3: time estimate ───────────────────────────────────────────────────────


describe('stage timings', () => {
  it('averages samples cumulatively, skips invalid ones and keeps stages apart', () => {
    const t = recordStageTimings(null, 'dev', [
      { stage: 'probe', ms: 1000 }, { stage: 'probe', ms: 2000 }, { stage: 'probe', ms: NaN }, { stage: 'probe', ms: -5 },
      { stage: 'decode', ms: 3000 },
    ]);
    expect(t).toEqual({ deviceProfile: 'dev', stages: { probe: { count: 2, avgMs: 1500 }, decode: { count: 1, avgMs: 3000 } } });
    const more = recordStageTimings(t, 'dev', [{ stage: 'probe', ms: 3000 }]);
    expect(more.stages.probe).toEqual({ count: 3, avgMs: 2000 });
    expect(t.stages.probe).toEqual({ count: 2, avgMs: 1500 }); // input not mutated
  });

  it('becomes a moving average past the window', () => {
    let t = recordStageTimings(null, 'dev', Array.from({ length: TIMING_WINDOW }, () => ({ stage: 'probe' as const, ms: 1000 })));
    expect(t.stages.probe).toEqual({ count: TIMING_WINDOW, avgMs: 1000 });
    t = recordStageTimings(t, 'dev', [{ stage: 'probe', ms: 1000 + TIMING_WINDOW * 100 }]);
    expect(t.stages.probe!.count).toBe(TIMING_WINDOW + 1);
    expect(t.stages.probe!.avgMs).toBeCloseTo(1100);
  });

  it('starts over for another device profile', () => {
    const a = recordStageTimings(null, 'dev-a', [{ stage: 'probe', ms: 500 }]);
    expect(recordStageTimings(a, 'dev-b', [{ stage: 'check', ms: 20 }])).toEqual({ deviceProfile: 'dev-b', stages: { check: { count: 1, avgMs: 20 } } });
  });

  it('uses the measured cost for this device, else the default', () => {
    const t = recordStageTimings(null, 'dev', [{ stage: 'probe', ms: 400 }]);
    expect(stageMs(t, 'dev', 'probe')).toBe(400);
    expect(stageMs(t, 'dev', 'decode')).toBe(DEFAULT_STAGE_MS.decode);
    expect(stageMs(t, 'other', 'probe')).toBe(DEFAULT_STAGE_MS.probe);
    expect(stageMs(null, null, 'check')).toBe(DEFAULT_STAGE_MS.check);
  });

  it('estimates Σ items × per-item cost', () => {
    const t = recordStageTimings(null, 'dev', [{ stage: 'probe', ms: 400 }, { stage: 'decode', ms: 2500 }]);
    expect(estimateMs({ probe: 10, check: 10, decode: 4 }, t, 'dev')).toBe(10 * 400 + 10 * DEFAULT_STAGE_MS.check + 4 * 2500);
    expect(estimateMs({}, t, 'dev')).toBe(0);
    expect(estimateMs({ decode: 2 }, null, null)).toBe(2 * DEFAULT_STAGE_MS.decode);
  });

  it('formats a rounded duration', () => {
    const min = 60_000;
    expect(formatEstimate(0)).toBe('under a minute');
    expect(formatEstimate(59_999)).toBe('under a minute');
    expect(formatEstimate(Infinity)).toBe('under a minute');
    expect(formatEstimate(min)).toBe('about 1 min');
    expect(formatEstimate(4.4 * min)).toBe('about 4 min');
    expect(formatEstimate(19.4 * min)).toBe('about 19 min');
    expect(formatEstimate(23 * min)).toBe('about 25 min');
    expect(formatEstimate(58 * min)).toBe('about 1 h');
    expect(formatEstimate(80 * min)).toBe('about 1 h 20 min');
    expect(formatEstimate(124 * min)).toBe('about 2 h');
  });
});

// ─── M3: work order and planning ─────────────────────────────────────────────

const item = (parsedPath: string, extra: Partial<IMediaObject> = {}): IMediaObject => ({
  ids: { tvdb: null, imdb: null, tmdb: null }, episodeNumber: 1, title: parsedPath, filename: parsedPath, path: `content://${parsedPath}`,
  parsedPath, isDirectory: false, poster: '', ...extra,
});
const book = (folderKey: string, names: string[], extra: Partial<IMediaAudiobook> = {}): IMediaAudiobook => ({
  ids: { itunes: null }, title: folderKey, folderKey, path: `content://${folderKey}`, poster: '',
  files: names.map((n) => ({ filename: n, path: `content://${folderKey}/${n}`, parsedPath: `${folderKey}/${n}` })),
  ...extra,
} as unknown as IMediaAudiobook);
const libState = (extra: Partial<AnalysisLibraryState>): AnalysisLibraryState => ({
  mediaLibrary: {}, movies: [], audiobooks: [], personal: [], watchProgress: {}, listenProgress: {}, ...extra,
} as AnalysisLibraryState);

describe('listAnalysisFiles', () => {
  it('orders in progress, then recently opened, then recently added; skips unavailable; parts follow their book', () => {
    const files = listAnalysisFiles(libState({
      movies: [
        item('old.mkv', { firstDetected: 1 }),
        item('new.mkv', { firstDetected: 5 }),
        item('opened.mkv', { lastOpened: 3 }),
        item('watching.mkv', { firstDetected: 0 }),
        item('gone.mkv', { unavailable: true, firstDetected: 9 }),
      ],
      audiobooks: [book('bk', ['01.mp3', 'cover.jpg', '02.mp3'], { lastOpened: 2 })],
      watchProgress: { 'watching.mkv': {} },
    }));
    expect(files.map((f) => f.parsedPath)).toEqual(['watching.mkv', 'opened.mkv', 'bk/01.mp3', 'bk/02.mp3', 'new.mkv', 'old.mkv']);
    expect(files.find((f) => f.parsedPath === 'bk/01.mp3')).toEqual({ parsedPath: 'bk/01.mp3', uri: 'content://bk/01.mp3', kind: 'audiobook', decodeTest: true });
    expect(files.find((f) => f.parsedPath === 'bk/02.mp3')!.decodeTest).toBe(false);
    expect(files.find((f) => f.parsedPath === 'new.mkv')).toEqual({ parsedPath: 'new.mkv', uri: 'content://new.mkv', kind: 'video', decodeTest: true });
  });
});

describe('planAnalysisWork', () => {
  const f = (parsedPath: string, decodeTest = true): AnalysisFile => ({ parsedPath, uri: `content://${parsedPath}`, kind: 'video', decodeTest });
  const okProbe: IMediaProbe = { fingerprint: '1', probedAt: 1, tracks: [{ index: 0, kind: 'video', kindIndex: 0, mimeType: 'video/avc', isDefault: true, isForced: false }] };
  const check = (deviceProfile: string, decoded = false): IPlaybackCheck => ({ deviceProfile, checkedAt: 1, support: { 0: 'handled' }, ...(decoded ? { decodeTest: { videoTrack: 0, videoOk: true } } : {}) });

  it('splits files into the work each stage still has', () => {
    const files = [f('new'), f('unreadable'), f('unsupported'), f('probed'), f('stale'), f('checked'), f('done'), f('part', false)];
    const work = planAnalysisWork(files, {
      unreadable: { ...okProbe, error: 'unreadable', tracks: [] },
      unsupported: { ...okProbe, error: 'unsupported-container', tracks: [] },
      probed: okProbe, stale: okProbe, checked: okProbe, done: okProbe, part: okProbe,
    }, { stale: check('old', true), checked: check('dev'), done: check('dev', true) }, 'dev');
    const names = (l: AnalysisFile[]) => l.map((x) => x.parsedPath);
    expect(names(work.probe)).toEqual(['new', 'unreadable']);
    expect(names(work.check)).toEqual(['probed', 'stale', 'part']);
    expect(names(work.decode)).toEqual(['new', 'probed', 'stale', 'checked']);
    expect(workCounts(work)).toEqual({ probe: 2, check: 5, decode: 4 });
  });

  it('treats every check as missing while the device profile is unknown', () => {
    const work = planAnalysisWork([f('a')], { a: okProbe }, { a: check('dev', true) }, null);
    expect(work.check).toHaveLength(1);
    expect(work.decode).toHaveLength(1);
  });
});
