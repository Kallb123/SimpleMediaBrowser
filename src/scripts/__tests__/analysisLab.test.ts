import type {
    CheckSupportResult,
    DecodeTestResult,
    LoudnessResult,
    ProbeResult,
    ProbeTrack,
    TrackSupport,
} from '@modules/zibo-media-analysis';
import {
    AUTO_TARGET_MIN_ITEMS,
    autoTarget,
    STANDARD_TARGET_LUFS,
    FLOOR_AUDIOBOOK_LUFS,
    FLOOR_VIDEO_LUFS,
    FULL_TOLERANCE_LU,
    SAMPLED_TOLERANCE_LU,
    addVolumeNote,
    appendVolumeSample,
    compareLiveVsFacts,
    compareManual,
    comparePlayer,
    csvField,
    defaultAudioTrack,
    defaultVideoTrack,
    floorVolume,
    isTrackPlayable,
    selectedTrack,
    gainToVolume,
    loudnessAgreement,
    median,
    parseReference,
    percentile,
    predictOutcome,
    referenceFor,
    reportToCsv,
    sampleWindows,
    summarizeReport,
    trackSupportLabel,
    worstSeverity,
    type LabFileResult,
    type LabReport,
    type PlayerObservation,
    type PredictedOutcome,
    type VolumeTestLog,
} from '@/scripts/analysisLab';

// ─── fixtures ────────────────────────────────────────────────────────────────

function track(p: Partial<ProbeTrack> & Pick<ProbeTrack, 'index' | 'kind' | 'kindIndex' | 'mimeType'>): ProbeTrack {
    return { isDefault: false, isForced: false, ...p };
}

const V = (index = 0, extra: Partial<ProbeTrack> = {}) =>
    track({ index, kind: 'video', kindIndex: 0, mimeType: 'video/avc', isDefault: true, ...extra });
const A = (index: number, kindIndex: number, extra: Partial<ProbeTrack> = {}) =>
    track({ index, kind: 'audio', kindIndex, mimeType: 'audio/ac3', channels: 6, ...extra });
const S = (index: number, kindIndex: number, extra: Partial<ProbeTrack> = {}) =>
    track({ index, kind: 'subtitle', kindIndex, mimeType: 'application/x-subrip', ...extra });

function probe(tracks: ProbeTrack[], extra: Partial<ProbeResult> = {}): ProbeResult {
    return { ok: true, container: 'video/x-matroska', durationSeconds: 3600, tracks, wallMs: 120, ...extra };
}

function verdict(index: number, ok: boolean, support = ok ? 'handled' : 'unsupported-subtype'): TrackSupport {
    return { index, support: support as TrackSupport['support'], supported: ok };
}

function support(live: TrackSupport[], fromFacts: TrackSupport[] = live): CheckSupportResult {
    return { live, fromFacts, wallMs: 5 };
}

function lufs(value: number | null, extra: Partial<LoudnessResult> = {}): LoudnessResult {
    return {
        ok: true, integratedLufs: value, truePeakDbtp: -1, samplePeakDbfs: -2, loudnessRangeLu: 5, spreadLu: 0,
        analysedSeconds: 180, durationSeconds: 3600, mode: 'sampled', meter: 'ebur128', wallMs: 4000, realtimeFactor: 45, ...extra,
    };
}

function file(extra: Partial<LabFileResult> = {}): LabFileResult {
    return { folderLabel: 'internal', filename: 'a.mkv', uri: 'content://x/a', loudness: {}, manual: 'not-tested', errors: [], ...extra };
}

function report(files: LabFileResult[]): LabReport {
    return { schemaVersion: 1, createdAt: '2026-01-01T00:00:00Z', appVersion: '1.0.0', device: null, files, volumeTests: [] };
}

// ─── sampleWindows ───────────────────────────────────────────────────────────

describe('sampleWindows', () => {
    it('returns 12 windows of 15 s between 5% and 95%, last ending at 95%', () => {
        const w = sampleWindows(3600);
        expect(w).toHaveLength(12);
        expect(w[0].startSeconds).toBeCloseTo(180);
        expect(w[11].startSeconds + w[11].durationSeconds).toBeCloseTo(3420);
        expect(w.every(x => x.durationSeconds === 15)).toBe(true);
        const steps = w.slice(1).map((x, i) => x.startSeconds - w[i].startSeconds);
        steps.forEach(s => expect(s).toBeCloseTo(steps[0]));
        expect(steps[0]).toBeGreaterThanOrEqual(15); // windows do not overlap
    });

    it('returns [] below n*windowSeconds (180 s)', () => {
        expect(sampleWindows(179.9)).toEqual([]);
        expect(sampleWindows(60)).toEqual([]);
        expect(sampleWindows(180)).toHaveLength(12);
    });

    it('returns [] for zero, negative, NaN and infinite durations', () => {
        for (const d of [0, -5, NaN, Infinity, -Infinity]) expect(sampleWindows(d)).toEqual([]);
    });

    it('honours custom parameters', () => {
        const w = sampleWindows(1000, 4, 10, 0.1, 0.9);
        expect(w).toHaveLength(4);
        expect(w[0].startSeconds).toBeCloseTo(100);
        expect(w[3].startSeconds + 10).toBeCloseTo(900);
        expect(sampleWindows(1000, 1, 10)).toHaveLength(1);
    });

    it('returns [] when windows cannot fit in the range', () => {
        expect(sampleWindows(200, 12, 15, 0.5, 0.51)).toEqual([]);
        expect(sampleWindows(200, 0)).toEqual([]);
    });
});

// ─── playability and track selection ─────────────────────────────────────────

describe('isTrackPlayable', () => {
    it('handled always plays; exceeds-capabilities plays for audio only; unsupported never', () => {
        for (const kind of ['video', 'audio', 'subtitle'] as const) {
            expect(isTrackPlayable(kind, 'handled')).toBe(true);
            for (const s of ['unsupported-subtype', 'unsupported-type', 'unsupported-drm'] as const) expect(isTrackPlayable(kind, s)).toBe(false);
        }
        expect(isTrackPlayable('audio', 'exceeds-capabilities')).toBe(true);
        expect(isTrackPlayable('video', 'exceeds-capabilities')).toBe(false);
        expect(isTrackPlayable('subtitle', 'exceeds-capabilities')).toBe(false);
    });
});

describe('selectedTrack', () => {
    it('prefers handled over exceeds-capabilities, even over the default flag', () => {
        const p = probe([V(0), A(1, 0, { isDefault: true }), A(2, 1)]);
        expect(selectedTrack(p, [verdict(1, false, 'exceeds-capabilities'), verdict(2, true)], 'audio')).toBe(1);
    });

    it('prefers the default among equals, then file order', () => {
        const p = probe([V(0), A(1, 0), A(2, 1, { isDefault: true }), A(3, 2)]);
        expect(selectedTrack(p, [verdict(1, true), verdict(2, true), verdict(3, true)], 'audio')).toBe(1);
        const noDefault = probe([V(0), A(1, 0), A(2, 1)]);
        expect(selectedTrack(noDefault, [verdict(1, true), verdict(2, true)], 'audio')).toBe(0);
    });

    it('tries an exceeds-capabilities video track (the player does), but nothing unsupported', () => {
        const p = probe([V(0, { mimeType: 'video/hevc' }), A(1, 0, { mimeType: 'audio/vnd.dts' })]);
        const s = [verdict(0, false, 'exceeds-capabilities'), verdict(1, false, 'unsupported-subtype')];
        expect(selectedTrack(p, s, 'video')).toBe(0);
        expect(selectedTrack(p, s, 'audio')).toBeUndefined();
    });

    it('treats missing verdicts as handled, and is undefined without tracks of that kind', () => {
        const p = probe([V(0), A(1, 0), A(2, 1, { isDefault: true })]);
        expect(selectedTrack(p, undefined, 'audio')).toBe(1);
        expect(selectedTrack(probe([V(0)]), [], 'audio')).toBeUndefined();
        expect(selectedTrack(null, [], 'video')).toBeUndefined();
    });
});

// ─── default tracks ──────────────────────────────────────────────────────────

describe('defaultAudioTrack / defaultVideoTrack', () => {
    it('picks the default-flagged audio track', () => {
        const p = probe([V(), A(1, 0), A(2, 1, { isDefault: true })]);
        expect(defaultAudioTrack(p)).toBe(1);
        expect(defaultVideoTrack(p)).toBe(0);
    });
    it('falls back to 0, then undefined', () => {
        expect(defaultAudioTrack(probe([V(), A(1, 0), A(2, 1)]))).toBe(0);
        expect(defaultAudioTrack(probe([V()]))).toBeUndefined();
        expect(defaultVideoTrack(probe([A(0, 0)]))).toBeUndefined();
        expect(defaultAudioTrack(undefined)).toBeUndefined();
    });
});

// ─── predictOutcome ──────────────────────────────────────────────────────────

describe('predictOutcome', () => {
    it('plain playable file', () => {
        const p = probe([V(0), A(1, 0, { isDefault: true }), S(2, 0)]);
        const o = predictOutcome(p, support([verdict(0, true), verdict(1, true), verdict(2, true)]));
        expect(o).toMatchObject({ opens: true, video: 'plays', audio: 'plays', defaultAudioPlays: true, subtitles: 'shown', hdr: false });
        expect(o.issues).toEqual([]);
    });

    it('unreadable and unsupported-container', () => {
        const unreadable = predictOutcome({ ok: false, error: 'unreadable', tracks: [], wallMs: 1 });
        expect(unreadable.opens).toBe(false);
        expect(unreadable.issues).toEqual(['unreadable']);
        expect(predictOutcome({ ok: false, error: 'timeout', tracks: [], wallMs: 1 }).issues).toEqual(['unreadable']);
        expect(predictOutcome({ ok: false, error: 'unsupported-container', tracks: [], wallMs: 1 }).issues).toEqual(['unsupported-container']);
        expect(predictOutcome(probe([])).issues).toEqual(['unsupported-container']);
    });

    it('no-video-decoder for unsupported HEVC / Dolby Vision', () => {
        const p = probe([V(0, { mimeType: 'video/dolby-vision', colorTransfer: 'pq' }), A(1, 0)]);
        const o = predictOutcome(p, support([verdict(0, false), verdict(1, true)]));
        expect(o.video).toBe('black-screen');
        expect(o.audio).toBe('plays');
        expect(o.hdr).toBe(true);
        expect(o.issues).toContain('no-video-decoder');
        const hevc = predictOutcome(probe([V(0, { mimeType: 'video/hevc' })]), support([verdict(0, false)]));
        expect(hevc.issues).toContain('no-video-decoder');
    });

    it('no-audio-decoder when no audio track is supported (silent video)', () => {
        const p = probe([V(0), A(1, 0, { mimeType: 'audio/true-hd' }), A(2, 1, { mimeType: 'audio/vnd.dts.hd' })]);
        const o = predictOutcome(p, support([verdict(0, true), verdict(1, false), verdict(2, false)]));
        expect(o.audio).toBe('silent');
        expect(o.defaultAudioPlays).toBe(false);
        expect(o.issues).toContain('no-audio-decoder');
        expect(o.issues).not.toContain('preferred-audio-unsupported');
    });

    it('preferred-audio-unsupported when only a non-default track plays', () => {
        const p = probe([V(0), A(1, 0, { isDefault: true }), A(2, 1)]);
        const o = predictOutcome(p, support([verdict(0, true), verdict(1, false), verdict(2, true)]));
        expect(o.audio).toBe('plays');
        expect(o.defaultAudioPlays).toBe(false);
        expect(o.issues).toContain('preferred-audio-unsupported');
        expect(o.issues).not.toContain('no-audio-decoder');
    });

    it('decode-failed from a failing decode test, or an all-zero audio decode', () => {
        const p = probe([V(0), A(1, 0)]);
        const s = support([verdict(0, true), verdict(1, true)]);
        const failedAudio: DecodeTestResult = {
            audio: { ok: false, decodedSeconds: 0, wallMs: 10, realtimeFactor: 0, allZero: false, peak: 0, errorMessage: 'x' },
            wallMs: 10,
        };
        const o1 = predictOutcome(p, s, failedAudio);
        expect(o1.issues).toContain('decode-failed');
        expect(o1.audio).toBe('silent');
        expect(o1.defaultAudioPlays).toBe(false);

        const silent: DecodeTestResult = {
            audio: { ok: true, decodedSeconds: 2, wallMs: 100, realtimeFactor: 20, allZero: true, peak: 0 },
            wallMs: 100,
        };
        const o2 = predictOutcome(p, s, silent);
        expect(o2.issues).toContain('decode-failed');
        expect(o2.audio).toBe('silent');

        const failedVideo: DecodeTestResult = {
            video: { ok: false, decodedSeconds: 0, wallMs: 10, realtimeFactor: 0, frames: 0 },
            wallMs: 10,
        };
        const o3 = predictOutcome(p, s, failedVideo);
        expect(o3.issues).toContain('decode-failed');
        expect(o3.video).toBe('black-screen');
    });

    it('an inconclusive video decode test is not a decode failure', () => {
        const p = probe([V(0), A(1, 0)]);
        const s = support([verdict(0, true), verdict(1, true)]);
        const o = predictOutcome(p, s, {
            video: { ok: false, inconclusive: true, decodedSeconds: 0, wallMs: 10000, realtimeFactor: 4.9, frames: 0, errorMessage: 'timed out' },
            wallMs: 10000,
        });
        expect(o.video).toBe('plays');
        expect(o.issues).not.toContain('decode-failed');
        expect(o.issues).not.toContain('may-stutter');
    });

    it('exceeds-capabilities counts as unsupported (a 10-bit HEVC file rated so failed on the Fire HD)', () => {
        const o = predictOutcome(probe([V(0, { mimeType: 'video/hevc' }), A(1, 0)]), support([verdict(0, false, 'exceeds-capabilities'), verdict(1, true)]));
        expect(o.video).toBe('black-screen');
        expect(o.issues).toContain('no-video-decoder');
    });

    it('an exceeds-capabilities audio track plays (DVB MKV: AC-3 default with no decoder + MP2)', () => {
        const p = probe([V(0), A(1, 0, { isDefault: true }), A(2, 1, { mimeType: 'audio/mpeg-L2', channels: 2 }), S(3, 0, { mimeType: 'application/dvbsubs' })]);
        const s = support([verdict(0, true), verdict(1, false, 'unsupported-subtype'), verdict(2, false, 'exceeds-capabilities'), verdict(3, true)]);
        expect(selectedTrack(p, s.live, 'audio')).toBe(1);
        // The lab decode-tests the MP2 track, and it decodes.
        const o = predictOutcome(p, s, {
            audio: { ok: true, decodedSeconds: 2, wallMs: 100, realtimeFactor: 20, allZero: false, peak: 0.5 },
            video: { ok: true, decodedSeconds: 1, wallMs: 300, realtimeFactor: 4, frames: 25 },
            wallMs: 400,
        });
        expect(o.audio).toBe('plays');
        expect(o.defaultAudioPlays).toBe(false);
        expect(o.issues).toEqual(['preferred-audio-unsupported']);
    });

    it('a failing decode of the selected non-default track makes the file silent but leaves the default verdict alone', () => {
        const p = probe([V(0), A(1, 0, { isDefault: true }), A(2, 1)]);
        const o = predictOutcome(p, support([verdict(0, true), verdict(1, false), verdict(2, true)]), {
            audio: { ok: false, decodedSeconds: 0, wallMs: 100, realtimeFactor: 0, allZero: false, peak: 0, errorMessage: 'x' },
            wallMs: 1,
        });
        expect(o.audio).toBe('silent');
        expect(o.defaultAudioPlays).toBe(false);
        expect(o.issues).toContain('decode-failed');
        expect(o.issues).not.toContain('preferred-audio-unsupported');
    });

    it('a reclaimed codec is not a decode failure', () => {
        const p = probe([V(0), A(1, 0)]);
        const s = support([verdict(0, true), verdict(1, true)]);
        const o = predictOutcome(p, s, {
            audio: { ok: false, reclaimed: true, decodedSeconds: 0, wallMs: 10, realtimeFactor: 0, allZero: true, peak: 0, errorMessage: 'reclaimed' },
            video: { ok: false, reclaimed: true, decodedSeconds: 0, wallMs: 10, realtimeFactor: 0, frames: 0, errorMessage: 'reclaimed' },
            wallMs: 20,
        });
        expect(o).toMatchObject({ video: 'plays', audio: 'plays', defaultAudioPlays: true });
        expect(o.issues).not.toContain('decode-failed');
    });

    it('may-stutter below 1.2x realtime, not at or above, and not when decode failed', () => {
        const p = probe([V(0)]);
        const s = support([verdict(0, true)]);
        const dt = (rtf: number, ok = true): DecodeTestResult => ({ video: { ok, decodedSeconds: 1, wallMs: 1000, realtimeFactor: rtf, frames: 24 }, wallMs: 1 });
        expect(predictOutcome(p, s, dt(1.19)).issues).toContain('may-stutter');
        expect(predictOutcome(p, s, dt(1.2)).issues).not.toContain('may-stutter');
        expect(predictOutcome(p, s, dt(3)).issues).not.toContain('may-stutter');
        expect(predictOutcome(p, s, dt(0.5, false)).issues).not.toContain('may-stutter');
    });

    it('subtitle issues, including cues-wrapped SSA', () => {
        const none = predictOutcome(probe([V(0), A(1, 0)]), support([verdict(0, true), verdict(1, true)]));
        expect(none.subtitles).toBe('none');
        expect(none.issues).toEqual(['no-subtitles']);

        const unsupported = predictOutcome(probe([V(0), S(1, 0, { mimeType: 'application/x-pgs' })]), support([verdict(0, true), verdict(1, false)]));
        expect(unsupported.subtitles).toBe('unsupported');
        expect(unsupported.issues).toContain('subtitles-unsupported');

        const ssa = predictOutcome(probe([V(0), S(1, 0, { mimeType: 'text/x-ssa' })]), support([verdict(0, true), verdict(1, true)]));
        expect(ssa.issues).toContain('subtitles-basic-styling');

        const cues = predictOutcome(
            probe([V(0), S(1, 0, { mimeType: 'application/x-media3-cues', codecs: 'text/x-ssa' })]),
            support([verdict(0, true), verdict(1, true)]),
        );
        expect(cues.issues).toContain('subtitles-basic-styling');

        const cuesSrt = predictOutcome(
            probe([V(0), S(1, 0, { mimeType: 'application/x-media3-cues', codecs: 'application/x-subrip' })]),
            support([verdict(0, true), verdict(1, true)]),
        );
        expect(cuesSrt.issues).toEqual([]);

        const mixed = predictOutcome(
            probe([V(0), S(1, 0, { mimeType: 'text/x-ssa' }), S(2, 1)]),
            support([verdict(0, true), verdict(1, true), verdict(2, true)]),
        );
        expect(mixed.issues).not.toContain('subtitles-basic-styling');
    });

    it('audio-only files only use the audiobook issue codes', () => {
        const p = probe([A(0, 0, { mimeType: 'audio/mp4a-latm' })], { container: 'audio/mp4' });
        const ok = predictOutcome(p, support([verdict(0, true)]));
        expect(ok.video).toBe('none');
        expect(ok.issues).toEqual([]);
        const bad = predictOutcome(p, support([verdict(0, false)]));
        expect(bad.issues).toEqual(['no-audio-decoder']);
        const zero = predictOutcome(p, support([verdict(0, true)]), {
            audio: { ok: true, decodedSeconds: 2, wallMs: 100, realtimeFactor: 20, allZero: true, peak: 0 },
            wallMs: 1,
        });
        expect(zero.issues).toEqual(['decode-failed']);
    });

    it('flags HDR from pq/hlg colour transfer', () => {
        expect(predictOutcome(probe([V(0, { colorTransfer: 'hlg' })])).hdr).toBe(true);
        expect(predictOutcome(probe([V(0, { colorTransfer: 'sdr' })])).hdr).toBe(false);
    });

    it('assumes playable when no support result is given', () => {
        const o = predictOutcome(probe([V(0), A(1, 0)]));
        expect(o.video).toBe('plays');
        expect(o.audio).toBe('plays');
    });
});

describe('worstSeverity', () => {
    it('ranks error over warning over info', () => {
        expect(worstSeverity([])).toBeNull();
        expect(worstSeverity(['no-subtitles'])).toBe('info');
        expect(worstSeverity(['no-subtitles', 'may-stutter'])).toBe('warning');
        expect(worstSeverity(['may-stutter', 'decode-failed'])).toBe('error');
    });
});

// ─── comparePlayer / compareLiveVsFacts ──────────────────────────────────────

describe('comparePlayer', () => {
    const p = probe([V(0), A(1, 0), A(2, 1), S(3, 0)], { durationSeconds: 100 });
    const s = support([verdict(0, true), verdict(1, true), verdict(2, true), verdict(3, true)]);
    const good: PlayerObservation = {
        loaded: true,
        videoTracks: [{ mimeType: 'video/avc', isSupported: true }],
        audioTrackCount: 2,
        subtitleTrackCount: 1,
        durationSeconds: 101,
    };

    it('no mismatches when everything agrees', () => {
        expect(comparePlayer(p, s, good)).toEqual([]);
    });

    it('probe opened but player failed, and the reverse', () => {
        const m = comparePlayer(p, s, { ...good, loaded: false, error: 'boom', videoTracks: [] });
        expect(m).toHaveLength(1);
        expect(m[0]).toMatch(/boom/);
        expect(comparePlayer(p, s, { ...good, loaded: false, timedOut: true })[0]).toMatch(/timed out/);
        const failedProbe: ProbeResult = { ok: false, error: 'unsupported-container', tracks: [], wallMs: 1 };
        expect(comparePlayer(failedProbe, undefined, good)[0]).toMatch(/could not open/);
        expect(comparePlayer(failedProbe, undefined, { ...good, loaded: false })).toEqual([]);
    });

    it('loaded but failed or stalled once playback started', () => {
        expect(comparePlayer(p, s, { ...good, played: true })).toEqual([]);
        const failed = comparePlayer(p, s, { ...good, played: false, playbackError: 'Decoder init failed' });
        expect(failed).toHaveLength(1);
        expect(failed[0]).toMatch(/playback failed \(Decoder init failed\)/);
        expect(comparePlayer(p, s, { ...good, played: false })[0]).toMatch(/did not start/);
    });

    it('video isSupported disagreement', () => {
        const m = comparePlayer(p, support([verdict(0, false), verdict(1, true), verdict(2, true), verdict(3, true)]), good);
        expect(m).toHaveLength(1);
        expect(m[0]).toMatch(/video track 0/);
        // Unknown player flag is not a mismatch.
        expect(comparePlayer(p, s, { ...good, videoTracks: [{}] })).toEqual([]);
    });

    it('track counts and duration', () => {
        const m = comparePlayer(p, s, { ...good, videoTracks: [], audioTrackCount: 1, subtitleTrackCount: 0, durationSeconds: 110 });
        expect(m.join('|')).toMatch(/video track count: probe 1, player 0/);
        expect(m.join('|')).toMatch(/audio track count: probe 2, player 1/);
        expect(m.join('|')).toMatch(/subtitle track count: probe 1, player 0/);
        expect(m.join('|')).toMatch(/duration/);
        expect(comparePlayer(p, s, { ...good, durationSeconds: 102 })).toEqual([]);
        expect(comparePlayer(p, s, { ...good, durationSeconds: undefined })).toEqual([]);
    });

    it('works without a support result', () => {
        expect(comparePlayer(p, undefined, good)).toEqual([]);
    });
});

describe('compareLiveVsFacts', () => {
    it('is empty when verdicts agree or no support', () => {
        expect(compareLiveVsFacts(undefined)).toEqual([]);
        expect(compareLiveVsFacts(support([verdict(0, true)]))).toEqual([]);
    });
    it('reports disagreements and missing entries', () => {
        const m = compareLiveVsFacts(support([verdict(0, true), verdict(1, true)], [verdict(0, false, 'unsupported-subtype')]));
        expect(m).toHaveLength(2);
        expect(m[0]).toMatch(/live handled vs facts unsupported-subtype/);
        expect(m[1]).toMatch(/no verdict from facts/);
        expect(compareLiveVsFacts(support([], [verdict(5, true)]))[0]).toMatch(/no live verdict/);
    });
});

// ─── compareManual ───────────────────────────────────────────────────────────

describe('compareManual', () => {
    const base: PredictedOutcome = { opens: true, video: 'plays', audio: 'plays', defaultAudioPlays: true, subtitles: 'shown', hdr: false, issues: [] };

    it('not-tested is always null', () => {
        expect(compareManual({ ...base, opens: false }, 'not-tested')).toBeNull();
    });
    it('played-fine', () => {
        expect(compareManual(base, 'played-fine')).toBeNull();
        expect(compareManual({ ...base, video: 'black-screen' }, 'played-fine')).toMatch(/black/);
        expect(compareManual({ ...base, audio: 'silent' }, 'played-fine')).toMatch(/silent/);
        expect(compareManual({ ...base, opens: false }, 'played-fine')).toMatch(/not open/);
        expect(compareManual({ ...base, defaultAudioPlays: false }, 'played-fine')).toMatch(/default audio/);
        expect(compareManual({ ...base, issues: ['may-stutter'] }, 'played-fine')).toBeNull();
    });
    it('black-screen / silent', () => {
        expect(compareManual({ ...base, video: 'black-screen' }, 'black-screen')).toBeNull();
        expect(compareManual(base, 'black-screen')).toMatch(/predicted video plays/);
        expect(compareManual({ ...base, audio: 'silent' }, 'silent')).toBeNull();
        expect(compareManual({ ...base, defaultAudioPlays: false }, 'silent')).toBeNull();
        expect(compareManual(base, 'silent')).toMatch(/predicted audio plays/);
    });
    it('no-subtitles, failed-to-open, stutters, wrong-colours', () => {
        expect(compareManual({ ...base, subtitles: 'none' }, 'no-subtitles')).toBeNull();
        expect(compareManual({ ...base, subtitles: 'unsupported' }, 'no-subtitles')).toBeNull();
        expect(compareManual(base, 'no-subtitles')).not.toBeNull();
        expect(compareManual({ ...base, opens: false }, 'failed-to-open')).toBeNull();
        expect(compareManual(base, 'failed-to-open')).not.toBeNull();
        expect(compareManual({ ...base, issues: ['may-stutter'] }, 'stutters')).toBeNull();
        expect(compareManual(base, 'stutters')).not.toBeNull();
        expect(compareManual({ ...base, hdr: true }, 'wrong-colours')).toBeNull();
        expect(compareManual(base, 'wrong-colours')).not.toBeNull();
    });
});

// ─── loudness agreement, volume ──────────────────────────────────────────────

describe('loudnessAgreement', () => {
    it('computes the delta and tolerance', () => {
        expect(loudnessAgreement(-23, -23.2, FULL_TOLERANCE_LU).within).toBe(true);
        const r = loudnessAgreement(-23, -24.5, SAMPLED_TOLERANCE_LU);
        expect(r.delta).toBeCloseTo(1.5);
        expect(r.within).toBe(false);
    });
    it('is null for nulls and non-finite values', () => {
        expect(loudnessAgreement(null, -23, 1)).toEqual({ delta: null, within: null });
        expect(loudnessAgreement(-23, undefined, 1)).toEqual({ delta: null, within: null });
        expect(loudnessAgreement(-Infinity, -23, 1)).toEqual({ delta: null, within: null });
        expect(loudnessAgreement(NaN, NaN, 1)).toEqual({ delta: null, within: null });
    });
});

describe('gainToVolume / floorVolume', () => {
    it('converts dB to linear and clamps to [0, 1]', () => {
        expect(gainToVolume(0)).toBe(1);
        expect(gainToVolume(-6.0206)).toBeCloseTo(0.5, 3);
        expect(gainToVolume(-20)).toBeCloseTo(0.1);
        expect(gainToVolume(+6)).toBe(1);
        expect(gainToVolume(-Infinity)).toBe(0);
        expect(gainToVolume(Infinity)).toBe(1);
        expect(gainToVolume(NaN)).toBe(1);
    });
    it('floorVolume attenuates loud items and leaves quiet ones at 1', () => {
        expect(floorVolume(-14, FLOOR_VIDEO_LUFS)).toBeCloseTo(Math.pow(10, -12 / 20));
        expect(floorVolume(-30, FLOOR_VIDEO_LUFS)).toBe(1);
        expect(floorVolume(-16, FLOOR_AUDIOBOOK_LUFS)).toBeCloseTo(Math.pow(10, -4 / 20));
        expect(floorVolume(-Infinity, -26)).toBe(1);
        expect(floorVolume(NaN, -26)).toBe(1);
    });
});

describe('volume log helpers', () => {
    const newLog = (): VolumeTestLog => ({ filename: 'a.mkv', kind: 'video', requestedVolume: 0.5, startedAt: 'now', samples: [], notes: [] });
    it('records only changes', () => {
        const log = newLog();
        expect(appendVolumeSample(log, { t: 0, volume: 0.5, playing: true })).toBe(true);
        expect(appendVolumeSample(log, { t: 1, volume: 0.5, playing: true })).toBe(false);
        expect(appendVolumeSample(log, { t: 2, volume: 0.2, playing: true })).toBe(true);
        expect(appendVolumeSample(log, { t: 3, volume: 0.2, playing: false })).toBe(true);
        expect(log.samples.map(s => s.t)).toEqual([0, 2, 3]);
    });
    it('adds notes, ignoring blanks', () => {
        const log = newLog();
        appendVolumeSample(log, { t: 0, volume: 0.5, playing: true });
        addVolumeNote(log, 5, '  phone call  ');
        addVolumeNote(log, 6, '   ');
        expect(log.notes).toEqual(['5.0 s: phone call']);
        expect(log.samples[1]).toMatchObject({ t: 5, volume: 0.5, playing: true, note: 'phone call' });
        // A note sample carries the last readback, so the next unchanged readback is not re-recorded.
        expect(appendVolumeSample(log, { t: 7, volume: 0.5, playing: true })).toBe(false);
    });
});

// ─── reference ───────────────────────────────────────────────────────────────

describe('parseReference / referenceFor', () => {
    const valid = {
        schemaVersion: 1,
        generatedAt: '2026-01-01T00:00:00Z',
        ffmpegVersion: '7.0',
        files: {
            'a.mkv': {
                durationSeconds: 3600, audioOrdinal: 0, integratedLufs: -23.4, loudnessRangeLu: 7, truePeakDbtp: -1.2,
                sampledIntegratedLufs: -23.1, windows: [{ startSeconds: 180, durationSeconds: 15 }],
                ffprobe: { format_name: 'matroska,webm', duration: 3600, streams: [] },
            },
        },
    };
    it('parses a valid reference', () => {
        const ref = parseReference(valid);
        expect(ref.files['a.mkv'].integratedLufs).toBe(-23.4);
        expect(ref.ffmpegVersion).toBe('7.0');
        expect(referenceFor(ref, 'a.mkv')?.audioOrdinal).toBe(0);
        expect(referenceFor(ref, 'missing.mkv')).toBeUndefined();
        expect(referenceFor(ref, 'toString')).toBeUndefined();
        expect(referenceFor(null, 'a.mkv')).toBeUndefined();
    });
    it('accepts nulls and missing optional parts', () => {
        const ref = parseReference({ schemaVersion: 1, files: { 'b.mp3': { integratedLufs: null, sampledIntegratedLufs: null } } });
        expect(ref.files['b.mp3'].integratedLufs).toBeNull();
        expect(ref.files['b.mp3'].windows).toEqual([]);
        expect(ref.files['b.mp3'].ffprobe.streams).toEqual([]);
    });
    it('maps non-finite numbers to null', () => {
        const ref = parseReference({ schemaVersion: 1, files: { x: { integratedLufs: -Infinity } } });
        expect(ref.files.x.integratedLufs).toBeNull();
    });
    it('throws readable errors', () => {
        expect(() => parseReference(null)).toThrow(/not a JSON object/);
        expect(() => parseReference([])).toThrow(/not a JSON object/);
        expect(() => parseReference({ schemaVersion: 2, files: {} })).toThrow(/schemaVersion 2/);
        expect(() => parseReference({ schemaVersion: 1 })).toThrow(/"files"/);
        expect(() => parseReference({ schemaVersion: 1, files: { a: 5 } })).toThrow(/files\["a"\] is not an object/);
        expect(() => parseReference({ schemaVersion: 1, files: { a: { integratedLufs: 'loud' } } })).toThrow(/"integratedLufs" must be a number/);
        expect(() => parseReference({ schemaVersion: 1, files: { a: { windows: 'x' } } })).toThrow(/"windows" must be an array/);
        expect(() => parseReference({ schemaVersion: 1, files: { a: { windows: [{ startSeconds: 1 }] } } })).toThrow(/windows\[0\]/);
        expect(() => parseReference({ schemaVersion: 1, files: { a: { ffprobe: 3 } } })).toThrow(/ffprobe/);
    });
});

// ─── statistics ──────────────────────────────────────────────────────────────

describe('median / percentile', () => {
    it('handles empty, single and unsorted inputs', () => {
        expect(median([])).toBeNull();
        expect(median([5])).toBe(5);
        expect(median([3, 1, 2])).toBe(2);
        expect(median([4, 1, 3, 2])).toBe(2.5);
    });
    it('interpolates percentiles and ignores non-finite values', () => {
        expect(percentile([1, 2, 3, 4, 5], 90)).toBeCloseTo(4.6);
        expect(percentile([1, 2, 3, 4, 5], 100)).toBe(5);
        expect(percentile([1, 2, 3, 4, 5], 0)).toBe(1);
        expect(percentile([1, NaN, Infinity, null, undefined, 3], 50)).toBe(2);
        expect(percentile([NaN], 50)).toBeNull();
        expect(percentile([1, 2], 150)).toBe(2);
    });
});

// ─── summary and CSV ─────────────────────────────────────────────────────────

describe('summarizeReport', () => {
    const p1 = probe([V(0), A(1, 0)], { wallMs: 100 });
    const p2 = probe([V(0), A(1, 0)], { wallMs: 300 });
    const files: LabFileResult[] = [
        file({
            filename: 'a.mkv', probe: p1, support: support([verdict(0, true), verdict(1, true)], [verdict(0, true), verdict(1, false)]),
            loudness: { ebur128Sampled: lufs(-23), ebur128Full: lufs(-23.2, { mode: 'full', realtimeFactor: 30 }), ffmpegSampled: lufs(-23.4, { meter: 'ffmpeg' }) },
            player: { loaded: true, videoTracks: [{ isSupported: false }], audioTrackCount: 1, subtitleTrackCount: 0 },
            manual: 'black-screen',
        }),
        file({
            filename: 'b.mkv', folderLabel: 'sd', probe: p2, support: support([verdict(0, false), verdict(1, true)]),
            loudness: { ebur128Sampled: { ...lufs(null), ok: false, errorMessage: 'nope' }, ffmpegFull: lufs(-20, { meter: 'ffmpeg', mode: 'full' }) },
            errors: ['one'],
        }),
        file({ filename: 'c.mkv', folderLabel: 'sd', probe: { ok: false, error: 'unreadable', tracks: [], wallMs: 500 } }),
    ];
    const reference = parseReference({
        schemaVersion: 1,
        files: {
            'a.mkv': { integratedLufs: -23.1, sampledIntegratedLufs: -22.9 },
            'b.mkv': { integratedLufs: -20.1, sampledIntegratedLufs: null },
        },
    });

    it('summarises', () => {
        const s = summarizeReport(report(files), reference);
        expect(s.fileCount).toBe(3);
        expect(s.errorCount).toBe(1);
        expect(s.probeMsByFolder.internal).toMatchObject({ count: 1, median: 100, max: 100 });
        expect(s.probeMsByFolder.sd).toMatchObject({ count: 2, median: 400, max: 500 });
        expect(s.issueCounts['no-video-decoder']).toBe(1);
        expect(s.issueCounts.unreadable).toBe(1);
        expect(s.issueCounts['no-subtitles']).toBe(2);
        expect(s.playerMismatches).toHaveLength(1);
        expect(s.playerMismatches[0].filename).toBe('a.mkv');
        expect(s.manualMismatches.map(m => m.filename)).toEqual(['a.mkv']);
        expect(s.liveVsFactsMismatches.map(m => m.filename)).toEqual(['a.mkv']);
        expect(s.meters.ebur128Sampled).toMatchObject({ runs: 2, ok: 1, failures: 1, realtimeMin: 45, realtimeMedian: 45 });
        expect(s.meters.ebur128Full).toMatchObject({ runs: 1, ok: 1, realtimeMedian: 30 });
        expect(s.meters.ffmpegFull.ok).toBe(1);
        expect(s.ebur128VsFfmpeg.sampled).toMatchObject({ compared: 1, withinTolerance: 1 });
        expect(s.ebur128VsFfmpeg.sampled.maxAbsDelta).toBeCloseTo(0.4);
        expect(s.ebur128VsFfmpeg.full.compared).toBe(0);
        expect(s.vsReference.ebur128Full).toMatchObject({ compared: 1, withinTolerance: 1 });
        expect(s.vsReference.ebur128Sampled.maxAbsDelta).toBeCloseTo(0.1);
        expect(s.vsReference.ffmpegFull).toMatchObject({ compared: 1, withinTolerance: 1 });
        expect(s.vsReference.ebur128SampledVsRefFull.compared).toBe(1);
    });

    it('omits reference stats without a reference and copes with an empty report', () => {
        expect(summarizeReport(report(files)).vsReference).toEqual({});
        const empty = summarizeReport(report([]));
        expect(empty.fileCount).toBe(0);
        expect(empty.meters.ebur128Full).toMatchObject({ runs: 0, realtimeMedian: null });
    });
});

describe('reportToCsv', () => {
    it('quotes per RFC 4180', () => {
        expect(csvField('plain')).toBe('plain');
        expect(csvField('a,b')).toBe('"a,b"');
        expect(csvField('say "hi"')).toBe('"say ""hi"""');
        expect(csvField('line\nbreak')).toBe('"line\nbreak"');
        expect(csvField(null)).toBe('');
        expect(csvField(false)).toBe('false');
        expect(csvField(0)).toBe('0');
    });

    it('writes a header and one row per file with consistent column counts', () => {
        const f = file({
            filename: 'Movie, "The" Cut.mkv',
            probe: probe([V(0, { mimeType: 'video/hevc' }), A(1, 0), S(2, 0, { mimeType: 'application/x-media3-cues', codecs: 'text/x-ssa' })], { wallMs: 123.4 }),
            support: support([verdict(0, true), verdict(1, true), verdict(2, true)]),
            decodeTest: {
                audio: { ok: true, decodedSeconds: 2, wallMs: 100, realtimeFactor: 20, allZero: false, peak: 0.5 },
                video: { ok: true, decodedSeconds: 1, wallMs: 500, realtimeFactor: 2, frames: 24 },
                wallMs: 600,
            },
            loudness: { ebur128Full: lufs(-23.456, { mode: 'full', realtimeFactor: 31.27, wallMs: 9000, meterMs: 1234, extractMs: 4321 }), ffmpegSampled: { ...lufs(null, { meter: 'ffmpeg' }), ok: false, errorMessage: 'bad, really' } },
            manual: 'played-fine',
        });
        const ref = parseReference({ schemaVersion: 1, files: { [f.filename]: { integratedLufs: -23.5, sampledIntegratedLufs: -23.0 } } });
        const csv = reportToCsv(report([f, file({ filename: 'none.mkv' })]), ref);
        const lines = csv.trimEnd().split('\r\n');
        expect(csv.endsWith('\r\n')).toBe(true);
        expect(lines).toHaveLength(3);
        expect(lines[0].startsWith('folder,filename,container,duration_s')).toBe(true);
        expect(lines[1]).toContain('"Movie, ""The"" Cut.mkv"');
        expect(lines[1]).toContain('hevc');
        expect(lines[1]).toContain('ac3(6ch)');
        expect(lines[1]).toContain('x-ssa');
        expect(lines[1]).toContain('-23.46');
        expect(lines[1]).toContain('31.3');
        const header = lines[0].split(',');
        const cell = (name: string) => lines[1].replace('"Movie, ""The"" Cut.mkv"', 'x').split(',')[header.indexOf(name)];
        expect(cell('ebur128Full_meter_ms')).toBe('1234');
        expect(cell('ebur128Full_extract_ms')).toBe('4321');
        expect(lines[1]).toContain('"error: bad, really"');
        expect(lines[1]).toContain('subtitles-basic-styling');
        expect(lines[1]).toContain(',-23.50,-23.00,');
        expect(cell('track_support')).toBe('v0:handled;a0:handled;s0:handled');
        expect(cell('manual')).toBe('played-fine');
        expect(cell('manual_mismatch')).toBe('');
        expect(lines[2].startsWith('internal,none.mkv,')).toBe(true);
        // Column count of the simple (unquoted-comma-free) header matches the empty row.
        const cols = (s: string) => s.split(',').length;
        expect(cols(lines[2])).toBe(cols(lines[0]));
    });

    it('handles an empty report and non-finite numbers', () => {
        expect(reportToCsv(report([])).trimEnd().split('\r\n')).toHaveLength(1);
        const f = file({ probe: probe([A(0, 0)], { durationSeconds: Infinity }), loudness: { ebur128Full: lufs(-Infinity as unknown as number) } });
        expect(() => reportToCsv(report([f]))).not.toThrow();
    });
});

// ─── autoTarget ──────────────────────────────────────────────────────────────

describe('autoTarget', () => {
    // The first Pixel 6 run: eight items near -23 LUFS and one at -32.
    const pixelRun = [-23.48, -23.25, -32.03, -23.32, -22.97, -23.31, -23.32, -23.31, -23.32];

    it('is P10 when that is above the floor', () => {
        const t = autoTarget(pixelRun, FLOOR_VIDEO_LUFS);
        expect(t.basis).toBe('p10');
        expect(t.count).toBe(9);
        expect(t.targetLufs).toBeCloseTo(-25.19, 2);
        expect(t.p10).toBe(t.targetLufs);
    });

    it('is the floor when P10 is below it', () => {
        const quiet = [-35, -34, -33, -32, -31, -30, -29, -28, -27, -26];
        const t = autoTarget(quiet, FLOOR_VIDEO_LUFS);
        expect(t.basis).toBe('floor');
        expect(t.targetLufs).toBe(FLOOR_VIDEO_LUFS);
        expect(t.p10).toBeCloseTo(-34.1, 5);
    });

    it('falls back to the standard target below the minimum sample', () => {
        const t = autoTarget([-30, -20, null, undefined, NaN, -Infinity], FLOOR_VIDEO_LUFS);
        expect(t).toMatchObject({ basis: 'standard', targetLufs: STANDARD_TARGET_LUFS, count: 2 });
        expect(autoTarget([], FLOOR_AUDIOBOOK_LUFS)).toMatchObject({ basis: 'standard', p10: null, count: 0 });
        expect(autoTarget(pixelRun.slice(0, AUTO_TARGET_MIN_ITEMS - 1), FLOOR_VIDEO_LUFS).basis).toBe('standard');
        expect(autoTarget(pixelRun.slice(0, AUTO_TARGET_MIN_ITEMS), FLOOR_VIDEO_LUFS).basis).not.toBe('standard');
    });
});

// ─── trackSupportLabel / CSV manual mismatch ─────────────────────────────────

describe('trackSupportLabel', () => {
    it('labels each live verdict by kind and kind index', () => {
        const p = probe([V(0), A(1, 0), A(2, 1), S(3, 0)]);
        const s = support([verdict(0, false, 'exceeds-capabilities'), verdict(1, false, 'unsupported-subtype'), verdict(2, true), verdict(3, true), verdict(9, true)]);
        expect(trackSupportLabel(p, s)).toBe('v0:exceeds-capabilities;a0:unsupported-subtype;a1:handled;s0:handled;#9:handled');
        expect(trackSupportLabel(p, undefined)).toBe('');
        expect(trackSupportLabel(undefined, s)).toBe('');
    });

    it('fills manual_mismatch and marks an inconclusive video decode in the CSV', () => {
        const f = file({
            filename: 'b.mkv',
            probe: probe([V(0, { mimeType: 'video/av01' }), A(1, 0)]),
            support: support([verdict(0, false, 'unsupported-subtype'), verdict(1, true)]),
            decodeTest: { video: { ok: false, inconclusive: true, decodedSeconds: 0, wallMs: 10000, realtimeFactor: 1, frames: 0 }, wallMs: 10000 },
            manual: 'played-fine',
        });
        const lines = reportToCsv(report([f])).trimEnd().split('\r\n');
        expect(lines[1]).toContain('"played fine, but predicted: video would be black"');
        expect(lines[1]).toContain(',inconclusive,');
    });

    it('writes facts_mismatches and marks a reclaimed audio decode in the CSV', () => {
        const f = file({
            probe: probe([V(0), A(1, 0)]),
            support: support([verdict(0, true), verdict(1, true)], [verdict(0, true), verdict(1, false, 'unsupported-subtype')]),
            decodeTest: { audio: { ok: false, reclaimed: true, decodedSeconds: 0, wallMs: 5, realtimeFactor: 0, allZero: true, peak: 0 }, wallMs: 5 },
        });
        const lines = reportToCsv(report([f])).trimEnd().split('\r\n');
        const header = lines[0].split(',');
        const cells = lines[1].split(',');
        expect(cells[header.indexOf('facts_mismatches')]).toBe('track 1: live handled vs facts unsupported-subtype');
        expect(cells[header.indexOf('decode_audio_ok')]).toBe('reclaimed');
    });
});
