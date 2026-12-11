import type { ProbeResult } from '@modules/zibo-media-analysis';
import { fingerprintOf, isLoudnessEntry, isMediaProbe, retainKeys, toMediaProbe } from '@/scripts/libraryAnalysis';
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
