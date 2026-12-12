import type { ILoudnessEntry, LoudnessMap } from '@/scripts/libraryAnalysis';
import {
  DEFAULT_NORMALISATION,
  describeGainPlan,
  categoryOf,
  computeGain,
  gainFor,
  gainToVolume,
  groupCohesion,
  percentileTarget,
  planLibrary,
  resolveTarget,
  selectProbeSet,
} from '@/scripts/LoudnessPlanner';
import type { TargetSettings } from '@/scripts/LoudnessPlanner';

const entry = (lufs: number, extra: Partial<ILoudnessEntry> = {}): ILoudnessEntry => ({
  lufs, peakDbfs: -1, spreadLu: 1, mode: 'sampled', track: 0, fingerprint: 'fp', measuredAt: 1, ...extra,
});
const auto: TargetSettings = { mode: 'auto', standardLufs: -23 };
const range = (from: number, n: number, step = 1) => Array.from({ length: n }, (_, i) => from + i * step);

describe('percentileTarget', () => {
  it('is null for no values', () => {
    expect(percentileTarget([], 10)).toBeNull();
    expect(percentileTarget([NaN, Infinity], 10)).toBeNull();
  });

  it('is the value itself for a single one', () => {
    expect(percentileTarget([-20], 10)).toBe(-20);
  });

  it('interpolates between ranks, whatever the input order', () => {
    // 11 values -30…-20: P10 is exactly the second-quietest.
    expect(percentileTarget(range(-20, 11, -1), 10)).toBeCloseTo(-29);
    expect(percentileTarget([-10, -20], 50)).toBeCloseTo(-15);
    expect(percentileTarget([-10, -20], 0)).toBe(-20);
    expect(percentileTarget([-10, -20], 100)).toBe(-10);
  });
});

describe('resolveTarget', () => {
  it('falls back to the standard target below the minimum sample', () => {
    expect(resolveTarget([], auto, 'video')).toEqual({ lufs: -23, source: 'standard', sampleSize: 0 });
    expect(resolveTarget(range(-20, 7), auto, 'video')).toEqual({ lufs: -23, source: 'standard', sampleSize: 7 });
    expect(resolveTarget(range(-20, 7), { ...auto, standardLufs: -24 }, 'video').lufs).toBe(-24);
  });

  it('picks the 10th percentile once there are enough items', () => {
    const t = resolveTarget(range(-24, 11), auto, 'video'); // -24…-14
    expect(t.source).toBe('auto');
    expect(t.lufs).toBeCloseTo(-23);
    expect(t.sampleSize).toBe(11);
    expect(t.floored).toBeUndefined();
  });

  it('identical items target their own level', () => {
    expect(resolveTarget(Array(10).fill(-21), auto, 'video').lufs).toBe(-21);
  });

  it('a bimodal library aims at the quiet cluster, so the loud one is turned down to it', () => {
    const values = [...Array(5).fill(-24), ...Array(15).fill(-16)];
    expect(resolveTarget(values, auto, 'video').lufs).toBeCloseTo(-24);
  });

  it('never goes below the floor, which differs per category', () => {
    const quiet = range(-40, 10);
    expect(resolveTarget(quiet, auto, 'video')).toMatchObject({ lufs: -26, floored: true });
    expect(resolveTarget(quiet, auto, 'audiobook')).toMatchObject({ lufs: -20, floored: true });
  });

  it('uses fixed and custom targets as given', () => {
    const values = range(-30, 20);
    expect(resolveTarget(values, { mode: 'standard', standardLufs: -24 }, 'video')).toMatchObject({ lufs: -24, source: 'standard' });
    expect(resolveTarget(values, { mode: 'custom', standardLufs: -23, customLufs: -18.5 }, 'video')).toMatchObject({ lufs: -18.5, source: 'custom' });
    expect(resolveTarget(values, { mode: 'custom', standardLufs: -23 }, 'video')).toMatchObject({ lufs: -23, source: 'standard' });
  });
});

describe('computeGain', () => {
  const opts = { maxCutDb: 20 };

  it('turns a louder item down to the target', () => {
    expect(computeGain(-14, -23, opts)).toEqual({ gainDb: -9, status: 'adjusted' });
    expect(computeGain(-23, -23, opts)).toEqual({ gainDb: 0, status: 'adjusted' });
  });

  it('cuts by at most maxCutDb', () => {
    expect(computeGain(0, -30, opts)).toEqual({ gainDb: -20, status: 'adjusted' });
    expect(computeGain(0, -30, { maxCutDb: 12 }).gainDb).toBe(-12);
  });

  it('leaves a quieter item alone and reports the shortfall', () => {
    expect(computeGain(-27, -23, opts)).toEqual({ gainDb: 0, status: 'below-target', shortfallDb: 4 });
  });

  it('lets an override win, attenuation only', () => {
    expect(computeGain(-14, -23, { ...opts, gainDbOverride: -3 })).toEqual({ gainDb: -3, status: 'overridden' });
    expect(computeGain(-27, -23, { ...opts, gainDbOverride: 5 })).toEqual({ gainDb: 0, status: 'overridden' });
    expect(computeGain(undefined, -23, { ...opts, gainDbOverride: -6 })).toEqual({ gainDb: -6, status: 'overridden' });
    expect(computeGain(-14, -23, { ...opts, gainDbOverride: NaN }).status).toBe('adjusted');
  });

  it('is unmeasured with no loudness', () => {
    expect(computeGain(undefined, -23, opts)).toEqual({ gainDb: 0, status: 'unmeasured' });
  });
});

describe('gainToVolume', () => {
  it('converts dB to a 0…1 volume', () => {
    expect(gainToVolume(0)).toBe(1);
    expect(gainToVolume(-6)).toBeCloseTo(0.501, 3);
    expect(gainToVolume(-20)).toBeCloseTo(0.1);
    expect(gainToVolume(6)).toBe(1);
    expect(gainToVolume(-Infinity)).toBe(0);
    expect(gainToVolume(NaN)).toBe(1);
  });
});

describe('groups', () => {
  it('tells cohesive from mixed seasons', () => {
    expect(groupCohesion([-23, -23.5, -24], 1.5)).toEqual({ cohesive: true, rangeLu: 1, meanLufs: -23.5 });
    expect(groupCohesion([-23, -26, -24], 1.5)).toMatchObject({ cohesive: false, rangeLu: 3 });
    expect(groupCohesion([], 1.5)).toBeNull();
  });

  it('probes first, middle and last', () => {
    expect(selectProbeSet([1, 2, 3, 4, 5, 6, 7])).toEqual([1, 4, 7]);
    expect(selectProbeSet([1, 2, 3, 4])).toEqual([1, 2, 4]);
    expect(selectProbeSet([1, 2])).toEqual([1, 2]);
  });
});

describe('planLibrary', () => {
  it('sorts keys into the two targets', () => {
    expect(categoryOf('movie:a')).toBe('video');
    expect(categoryOf('episode:a')).toBe('video');
    expect(categoryOf('personal:a')).toBe('video');
    expect(categoryOf('audiobook:a')).toBe('audiobook');
    expect(categoryOf('show:a')).toBeNull();
  });

  it('plans an empty library', () => {
    const plan = planLibrary({}, {});
    expect(plan.items).toEqual({});
    expect(plan.targets.video).toEqual({ lufs: -23, source: 'standard', sampleSize: 0 });
    expect(plan.summary.audiobook).toMatchObject({ measured: 0, adjusted: 0, belowTarget: 0, maxShortfallDb: 0 });
    expect(gainFor(plan, 'movie:x')).toEqual({ gainDb: 0, status: 'unmeasured' });
  });

  it('gives videos and audiobooks their own targets', () => {
    const loudness: LoudnessMap = {};
    range(-25, 10).forEach((l, i) => { loudness[`episode:e${i}`] = entry(l); }); // -25…-16, P10 ≈ -24.1
    range(-19, 10).forEach((l, i) => { loudness[`audiobook:b${i}`] = entry(l); }); // -19…-10, P10 ≈ -18.1
    const plan = planLibrary(loudness, {});
    expect(plan.targets.video.lufs).toBeCloseTo(-24.1);
    expect(plan.targets.audiobook.lufs).toBeCloseTo(-18.1);
    expect(plan.items['episode:e9']).toMatchObject({ category: 'video', status: 'adjusted' });
    expect(plan.items['episode:e9'].gainDb).toBeCloseTo(-8.1);
    expect(plan.items['episode:e0']).toMatchObject({ status: 'below-target' });
    expect(plan.summary.video).toMatchObject({ measured: 10, adjusted: 9, belowTarget: 1 });
    expect(plan.summary.video.maxShortfallDb).toBeCloseTo(0.9);
  });

  it('applies overrides, including on unmeasured items, and ignores unknown keys', () => {
    const plan = planLibrary(
      { 'movie:a': entry(-15), 'movie:b': entry(-30) },
      { 'movie:a': { gainDbOverride: -2 }, 'movie:c': { gainDbOverride: -4 }, 'movie:d': {}, 'show:x': { gainDbOverride: -1 } },
    );
    expect(plan.items['movie:a']).toEqual({ gainDb: -2, status: 'overridden', category: 'video' });
    expect(plan.items['movie:b']).toMatchObject({ status: 'below-target', shortfallDb: 7 });
    expect(plan.items['movie:c']).toEqual({ gainDb: -4, status: 'overridden', category: 'video' });
    expect(plan.items['movie:d']).toBeUndefined();
    expect(plan.items['show:x']).toBeUndefined();
    expect(plan.summary.video).toMatchObject({ measured: 2, overridden: 2, belowTarget: 1, adjusted: 0 });
    // Overridden items still count towards the target, since the measurement is still true.
    expect(plan.targets.video.sampleSize).toBe(2);
  });

  it('uses the options given', () => {
    const loudness: LoudnessMap = { 'movie:a': entry(-10) };
    const plan = planLibrary(loudness, {}, { ...DEFAULT_NORMALISATION, video: { mode: 'custom', standardLufs: -23, customLufs: -20 }, maxCutDb: 6 });
    expect(plan.items['movie:a'].gainDb).toBe(-6);
  });
});

describe('describeGainPlan', () => {
  it('says nothing is measured on an empty library', () => {
    expect(describeGainPlan(planLibrary({}, {}))).toEqual(['Video: nothing measured yet.', 'Audiobooks: nothing measured yet.']);
  });

  it('writes the summary line for each target', () => {
    const loudness: LoudnessMap = {};
    range(-22, 10).forEach((lufs, i) => { loudness[`movie:m${i}`] = entry(lufs); }); // P10 = −21.1
    loudness['audiobook:a'] = entry(-15);
    const plan = planLibrary(loudness, { 'movie:m9': { gainDbOverride: -2 } });
    expect(describeGainPlan(plan)).toEqual([
      'Video: 10 measured, target −21.1 LUFS, 8 levelled, 1 still quieter (up to 0.9 dB), 1 set by hand.',
      'Audiobooks: 1 book, target −23.0 LUFS (standard until 8 are measured), all levelled.',
    ]);
  });

  it('names a floored, standard or custom target', () => {
    const loudness: LoudnessMap = {};
    range(-40, 10).forEach((lufs, i) => { loudness[`movie:m${i}`] = entry(lufs); });
    expect(describeGainPlan(planLibrary(loudness, {}))[0]).toContain('target −26.0 LUFS (the lowest automatic target)');
    const opts = { ...DEFAULT_NORMALISATION, video: { mode: 'standard', standardLufs: -24 } as TargetSettings, audiobook: { mode: 'custom', customLufs: -18, standardLufs: -23 } as TargetSettings };
    loudness['audiobook:a'] = entry(-15);
    const lines = describeGainPlan(planLibrary(loudness, {}, opts), opts);
    expect(lines[0]).toContain('target −24.0 LUFS (standard)');
    expect(lines[1]).toBe('Audiobooks: 1 book, target −18.0 LUFS (custom), all levelled.');
  });
});
