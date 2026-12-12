import type { FormatSupport } from '@modules/zibo-media-analysis';
import type { IMediaProbe, IPlaybackCheck, IProbeTrack } from '@/scripts/libraryAnalysis';
import {
  ISSUE_CODES,
  ISSUE_SEVERITY,
  NOT_ANALYSED,
  badgeSeverity,
  codecName,
  fileIssues,
  issueMessage,
  knownErrorPrompt,
  knownPlaybackError,
  rollupIssues,
  worstSeverity,
} from '@/scripts/playbackIssues';
import type { IssueContext } from '@/scripts/playbackIssues';

const ctx: IssueContext = { deviceProfile: 'dev', hdrTypes: [], preferredAudioLanguage: null };

let nextIndex = 0;
const counters: Record<string, number> = {};
const track = (kind: IProbeTrack['kind'], mimeType: string, extra: Partial<IProbeTrack> = {}): IProbeTrack => {
  const kindIndex = counters[kind] ?? 0;
  counters[kind] = kindIndex + 1;
  return { index: nextIndex++, kind, kindIndex, mimeType, isDefault: kindIndex === 0, isForced: false, ...extra };
};
const reset = () => { nextIndex = 0; for (const k of Object.keys(counters)) delete counters[k]; };

const H264 = () => track('video', 'video/avc', { colorTransfer: 'sdr' });
const AC3 = (extra: Partial<IProbeTrack> = {}) => track('audio', 'audio/ac3', extra);
const DTS = (extra: Partial<IProbeTrack> = {}) => track('audio', 'audio/vnd.dts', extra);
const SRT = () => track('subtitle', 'application/x-media3-cues', { codecs: 'application/x-subrip' });
const ASS = () => track('subtitle', 'application/x-media3-cues', { codecs: 'text/x-ssa' });
const PGS = () => track('subtitle', 'application/pgs');

const probe = (tracks: IProbeTrack[], extra: Partial<IMediaProbe> = {}): IMediaProbe => ({ fingerprint: '1', probedAt: 1, tracks, ...extra });
/** A check from `dev` where every track not listed in `bad` is handled. */
const check = (p: IMediaProbe, bad: Record<number, FormatSupport> = {}, decodeTest?: IPlaybackCheck['decodeTest'], deviceProfile = 'dev'): IPlaybackCheck => ({
  deviceProfile,
  checkedAt: 1,
  support: Object.fromEntries(p.tracks.map((t) => [t.index, bad[t.index] ?? 'handled'])),
  ...(decodeTest ? { decodeTest } : {}),
});
const codes = (p: IMediaProbe | undefined, c?: IPlaybackCheck, sidecars = 0, context = ctx) => fileIssues(p, c, sidecars, context).issues;

beforeEach(reset);

describe('fileIssues', () => {
  it('is empty and unanalysed without a probe', () => {
    expect(fileIssues(undefined, undefined, 0, ctx)).toEqual(NOT_ANALYSED);
  });

  it('reports probe failures', () => {
    expect(fileIssues(probe([], { error: 'unreadable' }), undefined, 0, ctx)).toEqual({ issues: ['unreadable'], probed: true, checked: false });
    expect(codes(probe([], { error: 'unsupported-container' }))).toEqual(['unsupported-container']);
    expect(codes(probe([]))).toEqual(['unsupported-container']);
  });

  it('finds nothing wrong with a well-supported file', () => {
    const p = probe([H264(), AC3(), SRT()]);
    expect(fileIssues(p, check(p), 0, ctx)).toEqual({ issues: [], probed: true, checked: true });
  });

  it('flags a video track no decoder handles, including exceeds-capabilities', () => {
    const p = probe([track('video', 'video/hevc'), AC3(), SRT()]);
    expect(codes(p, check(p, { 0: 'unsupported-subtype' }))).toEqual(['no-video-decoder']);
    expect(codes(p, check(p, { 0: 'exceeds-capabilities' }))).toEqual(['no-video-decoder']);
  });

  it('flags the silent video, but not an MP2 track rated exceeds-capabilities', () => {
    const p = probe([H264(), DTS(), SRT()]);
    expect(codes(p, check(p, { 1: 'unsupported-subtype' }))).toEqual(['no-audio-decoder']);
    reset();
    const mp2 = probe([H264(), track('audio', 'audio/mpeg-L2'), SRT()]);
    expect(codes(mp2, check(mp2, { 1: 'exceeds-capabilities' }))).toEqual([]);
  });

  it('flags a failed decode test on the tracks the player picks', () => {
    const p = probe([H264(), AC3(), SRT()]);
    expect(codes(p, check(p, {}, { videoTrack: 0, videoOk: false, audioTrack: 0, audioOk: true }))).toEqual(['decode-failed']);
    expect(codes(p, check(p, {}, { videoTrack: 0, videoOk: true, videoSpeed: 3, audioTrack: 0, audioOk: false }))).toEqual(['decode-failed']);
    // An inconclusive video test leaves videoOk unset: no issue.
    expect(codes(p, check(p, {}, { videoTrack: 0, audioTrack: 0, audioOk: true }))).toEqual([]);
  });

  it('flags a slow decode as may-stutter', () => {
    const p = probe([H264(), AC3(), SRT()]);
    expect(codes(p, check(p, {}, { videoTrack: 0, videoOk: true, videoSpeed: 0.8 }))).toEqual(['may-stutter']);
    expect(codes(p, check(p, {}, { videoTrack: 0, videoOk: true, videoSpeed: 1.5 }))).toEqual([]);
  });

  it('warns when the default or remembered-language audio track is the unplayable one', () => {
    const p = probe([H264(), DTS({ language: 'en', isDefault: true }), AC3({ language: 'de', isDefault: false }), SRT()]);
    const c = check(p, { 1: 'unsupported-subtype' });
    expect(codes(p, c)).toEqual(['preferred-audio-unsupported']);
    // Remembering German: the track that plays is the one wanted.
    expect(codes(p, c, 0, { ...ctx, preferredAudioLanguage: 'de' })).toEqual([]);
    // Remembering English (with a region) still matches the DTS track.
    expect(codes(p, c, 0, { ...ctx, preferredAudioLanguage: 'en-GB' })).toEqual(['preferred-audio-unsupported']);
  });

  it('handles subtitles: unsupported, styled, sidecar files and none', () => {
    let p = probe([H264(), AC3(), PGS()]);
    expect(codes(p, check(p, { 2: 'unsupported-type' }))).toEqual(['subtitles-unsupported']);
    reset();
    p = probe([H264(), AC3(), ASS()]);
    expect(codes(p, check(p))).toEqual(['subtitles-basic-styling']);
    reset();
    p = probe([H264(), AC3()]);
    expect(codes(p, check(p))).toEqual(['no-subtitles']);
    expect(codes(p, check(p), 2)).toEqual(['sidecar-subtitles-ignored']);
  });

  it('warns about HDR only when the display lacks it, and not before the display is known', () => {
    const pq = probe([track('video', 'video/hevc', { colorTransfer: 'pq' }), AC3(), SRT()]);
    const c = check(pq);
    expect(codes(pq, c, 0, { ...ctx, hdrTypes: [] })).toEqual(['hdr-unsupported']);
    expect(codes(pq, c, 0, { ...ctx, hdrTypes: ['hdr10'] })).toEqual([]);
    expect(codes(pq, c, 0, { ...ctx, hdrTypes: null })).toEqual([]);
    reset();
    const hlg = probe([track('video', 'video/hevc', { colorTransfer: 'hlg' }), AC3(), SRT()]);
    expect(codes(hlg, check(hlg), 0, { ...ctx, hdrTypes: ['hdr10'] })).toEqual(['hdr-unsupported']);
  });

  it('ignores verdicts from another device (stale) and from an unknown device', () => {
    const p = probe([H264(), DTS(), ASS()], {});
    const stale = check(p, { 1: 'unsupported-subtype' }, undefined, 'other');
    expect(fileIssues(p, stale, 1, ctx)).toEqual({ issues: ['sidecar-subtitles-ignored', 'subtitles-basic-styling'], probed: true, checked: false });
    expect(fileIssues(p, check(p, { 1: 'unsupported-subtype' }), 0, { ...ctx, deviceProfile: null }).checked).toBe(false);
  });

  it('gives audio-only files only the audiobook codes', () => {
    const p = probe([track('audio', 'audio/mpeg')]);
    expect(codes(p, check(p, { 0: 'unsupported-subtype' }), 3)).toEqual(['no-audio-decoder']);
    expect(codes(p, check(p))).toEqual([]);
    expect(codes(p, check(p, {}, { audioTrack: 0, audioOk: false }))).toEqual(['decode-failed']);
  });

  it('lists issues worst first', () => {
    const p = probe([H264(), DTS({ isDefault: true }), AC3({ isDefault: false }), PGS()]);
    const c = check(p, { 1: 'unsupported-subtype', 3: 'unsupported-type' }, { videoTrack: 0, videoOk: true, videoSpeed: 0.5 });
    expect(codes(p, c, 1)).toEqual(['preferred-audio-unsupported', 'subtitles-unsupported', 'sidecar-subtitles-ignored', 'may-stutter']);
  });
});

describe('rollup and severity', () => {
  it('rolls up an audiobook: every issue of any part, checked only when all are', () => {
    const ok = { issues: [], probed: true, checked: true };
    const bad = { issues: ['no-audio-decoder' as const], probed: true, checked: true };
    expect(rollupIssues([ok, bad, NOT_ANALYSED])).toEqual({ issues: ['no-audio-decoder'], probed: false, checked: false });
    expect(rollupIssues([ok, ok])).toEqual({ issues: [], probed: true, checked: true });
    expect(rollupIssues([])).toEqual(NOT_ANALYSED);
  });

  it('ranks severities and only badges errors and warnings', () => {
    expect(ISSUE_CODES.map((c) => ISSUE_SEVERITY[c])).toEqual([
      'error', 'error', 'error', 'error', 'error', 'warning', 'warning', 'warning', 'warning', 'warning', 'info', 'info',
    ]);
    expect(worstSeverity([])).toBeNull();
    expect(worstSeverity(['no-subtitles', 'may-stutter'])).toBe('warning');
    expect(worstSeverity(['unknown-code'])).toBe('info');
    expect(badgeSeverity(['no-subtitles'])).toBeNull();
    expect(badgeSeverity(['may-stutter', 'decode-failed'])).toBe('error');
  });

  it('fast-paths decoder errors but not an unreadable file or a warning', () => {
    expect(knownPlaybackError({ issues: ['no-audio-decoder', 'no-subtitles'], probed: true, checked: true })).toBe('no-audio-decoder');
    expect(knownPlaybackError({ issues: ['unsupported-container'], probed: true, checked: false })).toBe('unsupported-container');
    expect(knownPlaybackError({ issues: ['unreadable'], probed: true, checked: false })).toBeNull();
    expect(knownPlaybackError({ issues: ['may-stutter'], probed: true, checked: true })).toBeNull();
  });
});

describe('wording', () => {
  it('names codecs', () => {
    expect(codecName('audio/vnd.dts')).toBe('DTS');
    expect(codecName('audio/x-unknown')).toBe('audio/x-unknown');
  });

  it('names failing codecs in item lines, but keeps the player prompt plain', () => {
    const p = probe([H264(), DTS(), track('audio', 'audio/true-hd'), SRT()]);
    const c = check(p, { 1: 'unsupported-subtype', 2: 'unsupported-subtype' });
    expect(issueMessage('no-audio-decoder', p, c)).toBe("No sound: this device can't decode DTS and Dolby TrueHD. Try the external player.");
    expect(knownErrorPrompt('no-audio-decoder', p)).toEqual({
      heading: 'This video has no sound here',
      message: 'Another video app might play it with sound.',
    });
    expect(knownErrorPrompt('no-video-decoder', p).heading).toBe("The picture won't show here");
    expect(knownErrorPrompt('decode-failed', p).heading).toBe("This video won't play here");
    reset();
    const book = probe([track('audio', 'audio/x-ms-wma')]);
    expect(knownErrorPrompt('no-audio-decoder', book)).toEqual({ heading: "This won't play here", message: 'Another app might be able to play it.' });
  });

  it('has a line for every code', () => {
    for (const code of ISSUE_CODES) expect(issueMessage(code).length).toBeGreaterThan(5);
  });
});
