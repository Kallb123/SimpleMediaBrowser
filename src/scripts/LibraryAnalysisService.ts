/**
 * LibraryAnalysisService: the background pass behind library analysis (docs/library-analysis-plan.md
 * §3.4, milestone M3). It works through the library one file at a time:
 *
 *   1. probe  — headers only (`probe`), stored as device-independent facts (`probes`);
 *   2. check  — Media3's verdict per track from those facts (`checkSupport`, no file I/O);
 *   3. decode — a short real decode of the tracks the player would pick (`decodeTest`).
 *
 * Stages run in that order over everything, so the cheap, useful results come first. Work is
 * re-planned from the stored data on every run (`planAnalysisWork`), so there is no separate queue
 * to persist: whatever isn't stored yet is still to do, and a stopped run simply continues next time.
 *
 * - Runs after every completed scan (and when a part is switched on); a scan or video playback
 *   pauses it. Like FileScanner it talks to the store only through `librarySink`.
 * - A background run decode-tests at most {@link BACKGROUND_DECODE_BUDGET} files; "Analyse library
 *   now" (`foreground`) does everything and keeps the screen on, because locking it can make the
 *   system take the decoder away (M0).
 * - A decoder taken back by the system (`reclaimed`) ends the run without recording anything for
 *   that file; it is retried {@link RECLAIM_RETRY_MS} later.
 * - Verdicts are tagged with the device profile; a different profile drops the old ones first.
 */
import { ZiboMediaAnalysis } from '@modules/zibo-media-analysis';
import type { DecodeTestResult } from '@modules/zibo-media-analysis';
import { librarySink } from '@/scripts/librarySink';
import { logger } from '@/scripts/Logger';
import { createThrottledDispatcher } from '@/scripts/throttledDispatch';
import {
    estimateMs,
    listAnalysisFiles,
    planAnalysisWork,
    selectedTrack,
    toMediaProbe,
    verdictsOf,
    workCounts,
} from '@/scripts/libraryAnalysis';
import type { AnalysisFile, AnalysisStage, IPlaybackCheck, PlaybackCheckMap, ProbeMap } from '@/scripts/libraryAnalysis';
import { retainPlaybackChecksFor, setPlaybackChecks, setProbes } from '@/store/libraryReducer';
import { setAnalysisProgress, IDLE_ANALYSIS_PROGRESS } from '@/store/scanReducer';
import { recordLibraryAnalysisTimings, setLibraryAnalysisDevice } from '@/store/settingsReducer';

const TAG = 'LibraryAnalysis';

/** The native calls the service uses; injectable so tests can run it without the module. */
export type AnalysisNative = Pick<
    NonNullable<typeof ZiboMediaAnalysis>,
    'deviceProfile' | 'probe' | 'checkSupport' | 'decodeTest' | 'cancel' | 'setKeepScreenOn'
>;

/** Decode tests a background run does before stopping (each costs a few seconds of decoding). */
export const BACKGROUND_DECODE_BUDGET = 25;
/** Wait after a scan finishes before starting, so the scan's own trailing work settles first. */
export const POST_SCAN_DELAY_MS = 3000;
/** Retry delay after the system took a decoder away (usually the app went to the background). */
export const RECLAIM_RETRY_MS = 5 * 60_000;
/** Results are written to the store in batches of this many items (or at the end of a stage). */
const FLUSH_EVERY = 20;

export type PauseReason = 'scan' | 'playback';

export interface RunOptions {
    /** "Analyse library now": no decode budget, screen kept on. */
    foreground?: boolean;
}

class StopRun extends Error {}

export class LibraryAnalysisService {
    private static instance: LibraryAnalysisService | null = null;

    static getInstance(): LibraryAnalysisService {
        if (!LibraryAnalysisService.instance) LibraryAnalysisService.instance = new LibraryAnalysisService(ZiboMediaAnalysis);
        return LibraryAnalysisService.instance;
    }

    private running = false;
    private stopRequested = false;
    private readonly pauses = new Set<PauseReason>();
    private timer: ReturnType<typeof setTimeout> | null = null;
    private keepingScreenOn = false;
    private profile: string | null = null;
    private readonly progress = createThrottledDispatcher((p: typeof IDLE_ANALYSIS_PROGRESS) => {
        librarySink.dispatch(setAnalysisProgress(p));
    }, 250);

    constructor(private readonly native: AnalysisNative | null) {}

    /** Whether this build has the native module (Android builds; not Expo Go, web or Jest). */
    get available(): boolean {
        return this.native !== null;
    }

    get isRunning(): boolean {
        return this.running;
    }

    /** This device's profile hash once a run (or {@link deviceProfile}) has asked for it. */
    get knownDeviceProfile(): string | null {
        return this.profile;
    }

    /**
     * Asks the native side for the device profile (cached), and records its hash and display HDR
     * types in settings when they changed, for the issue checks (M4). Null without the module.
     */
    async deviceProfile(): Promise<string | null> {
        if (!this.native) return null;
        if (!this.profile) {
            const profile = await this.native.deviceProfile();
            this.profile = profile.profileHash;
            const hdrTypes = [...(profile.display?.hdrTypes ?? [])].sort();
            const stored = librarySink.getState().settingsReducer.libraryAnalysisDevice;
            if (stored?.profileHash !== profile.profileHash || stored.hdrTypes.join() !== hdrTypes.join()) {
                librarySink.dispatch(setLibraryAnalysisDevice({ profileHash: profile.profileHash, hdrTypes }));
            }
        }
        return this.profile;
    }

    private enabled(): boolean {
        const parts = librarySink.getState().settingsReducer.libraryAnalysis;
        return !!parts && (parts.compatibility || parts.normalisation);
    }

    /** Starts a run after `delayMs` unless one is running or scheduled. */
    schedule(delayMs: number, options: RunOptions = {}): void {
        if (this.timer || this.running || !this.native) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.run(options);
        }, delayMs);
    }

    /** Called by `wireServices` when a scan starts or ends. */
    onScanningChanged(scanning: boolean): void {
        if (scanning) {
            this.pause('scan');
        } else {
            this.resume('scan');
            if (this.enabled()) this.schedule(POST_SCAN_DELAY_MS);
        }
    }

    /** Stops the running call at its next checkpoint and holds further runs until {@link resume}. */
    pause(reason: PauseReason): void {
        this.pauses.add(reason);
        if (this.running) {
            this.stopRequested = true;
            this.native?.cancel();
        }
    }

    /** Lifts a pause; a run that a pause interrupted picks up where it stopped. */
    resume(reason: PauseReason): void {
        if (!this.pauses.delete(reason) || this.pauses.size > 0) return;
        if (this.enabled()) this.schedule(POST_SCAN_DELAY_MS);
    }

    /** Stops the current run (if any) and any scheduled one. Stored results are kept. */
    stop(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (this.running) {
            this.stopRequested = true;
            this.native?.cancel();
        }
    }

    /** The screen showing a foreground run went away: let the screen lock again (the run goes on). */
    releaseScreen(): void {
        this.setKeepScreenOn(false);
    }

    private setKeepScreenOn(on: boolean): void {
        if (this.keepingScreenOn === on || !this.native) return;
        this.keepingScreenOn = on;
        try {
            this.native.setKeepScreenOn(on);
        } catch (e) {
            logger.warn(TAG, 'setKeepScreenOn failed', e);
        }
    }

    /**
     * One pass over the library. Resolves when done, stopped, paused or out of budget; never
     * rejects. Does nothing when analysis is off, the module is missing, a run is already going,
     * or a scan / playback has paused it.
     */
    async run(options: RunOptions = {}): Promise<void> {
        const native = this.native;
        if (!native || this.running || this.pauses.size > 0 || !this.enabled()) return;
        this.running = true;
        this.stopRequested = false;
        const foreground = !!options.foreground;
        if (foreground) this.setKeepScreenOn(true);
        const started = Date.now();
        let reclaimed = false;
        try {
            const profile = await this.deviceProfile();
            if (!profile) return;
            librarySink.dispatch(retainPlaybackChecksFor(profile));

            await this.runProbes(native, foreground);
            await this.runChecks(native, profile, foreground);
            reclaimed = await this.runDecodeTests(native, profile, foreground);
            logger.log(TAG, `Run finished in ${Math.round((Date.now() - started) / 1000)} s`);
        } catch (e) {
            if (e instanceof StopRun) logger.log(TAG, 'Run stopped');
            else logger.error(TAG, 'Run failed', e);
        } finally {
            this.running = false;
            if (foreground) this.setKeepScreenOn(false);
            this.progress.cancel();
            librarySink.dispatch(setAnalysisProgress(IDLE_ANALYSIS_PROGRESS));
        }
        if (reclaimed) {
            logger.warn(TAG, `The system took a decoder back; retrying in ${RECLAIM_RETRY_MS / 60000} min`);
            this.schedule(RECLAIM_RETRY_MS);
        }
    }

    // ── stages ────────────────────────────────────────────────────────────────

    private state() {
        return librarySink.getState().libraryReducer;
    }

    private plan() {
        const lib = this.state();
        return planAnalysisWork(listAnalysisFiles(lib), lib.probes ?? {}, lib.playbackChecks ?? {}, this.profile);
    }

    private checkpoint(): void {
        if (this.stopRequested || this.pauses.size > 0) throw new StopRun();
    }

    /** Publishes progress, with time left for this and the later stages. */
    private report(stage: AnalysisStage, done: number, total: number, foreground: boolean, laterCounts: Partial<Record<AnalysisStage, number>>): void {
        const timings = librarySink.getState().settingsReducer.libraryAnalysisTimings;
        const remainingMs = estimateMs({ ...laterCounts, [stage]: total - done }, timings, this.profile);
        this.progress.throttled({ running: true, stage, done, total, remainingMs, foreground });
    }

    /** Runs `work` over `files` with progress, batched store writes and timing samples. */
    private async stage(
        stage: AnalysisStage,
        files: readonly AnalysisFile[],
        foreground: boolean,
        laterCounts: Partial<Record<AnalysisStage, number>>,
        work: (file: AnalysisFile) => Promise<boolean>,
        flush: () => void,
    ): Promise<void> {
        if (files.length === 0) return;
        logger.log(TAG, `${stage}: ${files.length} file(s)`);
        const samples: { stage: AnalysisStage; ms: number }[] = [];
        const flushAll = () => {
            flush();
            if (samples.length > 0 && this.profile) {
                librarySink.dispatch(recordLibraryAnalysisTimings({ deviceProfile: this.profile, samples: samples.splice(0) }));
            }
        };
        try {
            for (let i = 0; i < files.length; i++) {
                this.checkpoint();
                this.report(stage, i, files.length, foreground, laterCounts);
                const t0 = Date.now();
                const counted = await work(files[i]);
                if (counted) samples.push({ stage, ms: Date.now() - t0 });
                if ((i + 1) % FLUSH_EVERY === 0) flushAll();
            }
        } finally {
            flushAll();
        }
    }

    /** True for the promise rejection a native `cancel()` causes. */
    private static isCancel(e: unknown): boolean {
        return !!e && typeof e === 'object' && (e as { code?: string }).code === 'ERR_CANCELLED';
    }

    private async runProbes(native: AnalysisNative, foreground: boolean): Promise<void> {
        const work = this.plan();
        const later = workCounts(work);
        let batch: ProbeMap = {};
        await this.stage('probe', work.probe, foreground, { check: later.check, decode: later.decode }, async (file) => {
            try {
                const result = await native.probe(file.uri);
                const stored = toMediaProbe(result, Date.now());
                if (stored) batch[file.parsedPath] = stored;
                else logger.warn(TAG, `Probe of ${file.parsedPath} failed (${result.error}): ${result.errorMessage ?? ''}; will retry`);
                return true;
            } catch (e) {
                if (LibraryAnalysisService.isCancel(e)) throw new StopRun();
                logger.warn(TAG, `Probe of ${file.parsedPath} threw`, e);
                return false;
            }
        }, () => {
            if (Object.keys(batch).length === 0) return;
            librarySink.dispatch(setProbes(batch));
            batch = {};
        });
    }

    private async runChecks(native: AnalysisNative, profile: string, foreground: boolean): Promise<void> {
        const work = this.plan();
        let batch: PlaybackCheckMap = {};
        await this.stage('check', work.check, foreground, { decode: work.decode.length }, async (file) => {
            const probe = this.state().probes[file.parsedPath];
            if (!probe) return false;
            try {
                const result = await native.checkSupport(probe.tracks);
                const support: IPlaybackCheck['support'] = {};
                for (const v of result.verdicts) support[v.index] = v.support;
                batch[file.parsedPath] = { deviceProfile: profile, checkedAt: Date.now(), support };
                return true;
            } catch (e) {
                if (LibraryAnalysisService.isCancel(e)) throw new StopRun();
                logger.warn(TAG, `Support check of ${file.parsedPath} threw`, e);
                return false;
            }
        }, () => {
            if (Object.keys(batch).length === 0) return;
            librarySink.dispatch(setPlaybackChecks(batch));
            batch = {};
        });
    }

    /** Returns true when the run ended because the system reclaimed a decoder. */
    private async runDecodeTests(native: AnalysisNative, profile: string, foreground: boolean): Promise<boolean> {
        const all = this.plan().decode.filter((f) => {
            const check = this.state().playbackChecks[f.parsedPath];
            return check?.deviceProfile === profile; // only files checked on this device
        });
        const files = foreground ? all : all.slice(0, BACKGROUND_DECODE_BUDGET);
        let reclaimed = false;
        let batch: PlaybackCheckMap = {};
        try {
            await this.stage('decode', files, foreground, {}, async (file) => {
                const lib = this.state();
                const probe = lib.probes[file.parsedPath];
                const check = lib.playbackChecks[file.parsedPath];
                if (!probe || !check) return false;
                const verdicts = verdictsOf(check);
                const audioTrack = selectedTrack(probe, verdicts, 'audio');
                const videoTrack = file.kind === 'video' ? selectedTrack(probe, verdicts, 'video') : undefined;
                if (audioTrack === undefined && videoTrack === undefined) {
                    // Nothing the player would try: the verdicts already say it won't play.
                    batch[file.parsedPath] = { ...check, decodeTest: {} };
                    return false;
                }
                let result: DecodeTestResult;
                try {
                    result = await native.decodeTest(file.uri, { audioTrack, videoTrack });
                } catch (e) {
                    if (LibraryAnalysisService.isCancel(e)) throw new StopRun();
                    logger.warn(TAG, `Decode test of ${file.parsedPath} threw`, e);
                    return false;
                }
                if (result.audio?.reclaimed || result.video?.reclaimed) {
                    reclaimed = true;
                    throw new StopRun();
                }
                batch[file.parsedPath] = { ...check, decodeTest: decodeSummary(result, audioTrack, videoTrack) };
                return true;
            }, () => {
                if (Object.keys(batch).length === 0) return;
                librarySink.dispatch(setPlaybackChecks(batch));
                batch = {};
            });
        } catch (e) {
            if (!(e instanceof StopRun) || !reclaimed) throw e;
        }
        if (!foreground && all.length > files.length && !reclaimed) {
            logger.log(TAG, `Decode budget reached; ${all.length - files.length} file(s) left for later runs`);
        }
        return reclaimed;
    }
}

/**
 * What is stored from a decode test. A test that ran out of time before reaching its start point
 * (`inconclusive`) leaves `videoOk` unset: it neither passed nor failed, and isn't repeated.
 */
export function decodeSummary(result: DecodeTestResult, audioTrack: number | undefined, videoTrack: number | undefined): NonNullable<IPlaybackCheck['decodeTest']> {
    const out: NonNullable<IPlaybackCheck['decodeTest']> = {};
    if (result.audio && audioTrack !== undefined) {
        out.audioTrack = audioTrack;
        out.audioOk = result.audio.ok && !result.audio.allZero;
    }
    if (result.video && videoTrack !== undefined) {
        out.videoTrack = videoTrack;
        if (!result.video.inconclusive) out.videoOk = result.video.ok;
        if (result.video.ok) out.videoSpeed = result.video.realtimeFactor;
    }
    return out;
}
