/**
 * LibraryAnalysisService: the background pass behind library analysis (docs/library-analysis-plan.md
 * §3.4, milestone M3). It works through the library one file at a time:
 *
 *   1. probe  — headers only (`probe`), stored as device-independent facts (`probes`);
 *   2. check  — Media3's verdict per track from those facts (`checkSupport`, no file I/O);
 *   3. decode — (compatibility on) a short real decode of the tracks the player would pick
 *      (`decodeTest`);
 *   4. loudness — (normalisation on) sampled loudness of the track the player would pick
 *      (`measureLoudness`), grouped per season / audiobook as `loudnessPlan.ts` plans it (M5).
 *      Files with a known playback error are skipped: the player hands them to another app.
 *
 * Stages run in that order over everything, so the cheap, useful results come first. Work is
 * re-planned from the stored data on every run (`planAnalysisWork`), so there is no separate queue
 * to persist: whatever isn't stored yet is still to do, and a stopped run simply continues next time.
 *
 * - Runs after every completed scan (and when a part is switched on); a scan or video playback
 *   pauses it. Like FileScanner it talks to the store only through `librarySink`.
 * - A background run decode-tests at most {@link BACKGROUND_DECODE_BUDGET} files and makes at most
 *   {@link BACKGROUND_LOUDNESS_BUDGET} loudness measurements; "Analyse library now" (`foreground`)
 *   does everything.
 * - Screen off (M8, setting `libraryAnalysisScreenOff`, on by default): once a run has work, it
 *   holds the device with a foreground service (progress notification with a Stop button, partial
 *   wake lock, and a headless JS task so timers keep running) until it ends, so it keeps going
 *   with the screen locked. With the setting off, or if the system refuses the service, a
 *   foreground run keeps the screen on instead, because locking it can make the system take the
 *   decoder away (M0).
 * - A decoder taken back by the system (`reclaimed`) ends the run without recording anything for
 *   that file; it is retried {@link RECLAIM_RETRY_MS} later.
 * - Verdicts are tagged with the device profile; a different profile drops the old ones first.
 */
import { ZiboMediaAnalysis } from '@modules/zibo-media-analysis';
import type { BackgroundWorkContent, DecodeTestResult } from '@modules/zibo-media-analysis';
import {
    BACKGROUND_LOUDNESS_BUDGET,
    bookEntry,
    fileLoudness,
    inheritedEntry,
    itemEntry,
    jobMeasurements,
    loudnessMeasurements,
    planLoudnessWork,
    sampleWindows,
} from '@/scripts/loudnessPlan';
import type { FileLoudness, LoudnessFile, LoudnessJob } from '@/scripts/loudnessPlan';
import { librarySink } from '@/scripts/librarySink';
import { logger } from '@/scripts/Logger';
import { createThrottledDispatcher } from '@/scripts/throttledDispatch';
import {
    ANALYSIS_STAGE_LABELS,
    estimateMs,
    fingerprintOf,
    formatEstimate,
    listAnalysisFiles,
    planAnalysisWork,
    selectedTrack,
    toMediaProbe,
    verdictsOf,
    workCounts,
} from '@/scripts/libraryAnalysis';
import type { AnalysisFile, AnalysisStage, IPlaybackCheck, LoudnessMap, PlaybackCheckMap, ProbeMap } from '@/scripts/libraryAnalysis';
import { retainPlaybackChecksFor, setLoudnessEntries, setPlaybackChecks, setProbes } from '@/store/libraryReducer';
import { setAnalysisProgress, IDLE_ANALYSIS_PROGRESS } from '@/store/scanReducer';
import { recordLibraryAnalysisTimings, setLibraryAnalysisDevice } from '@/store/settingsReducer';

const TAG = 'LibraryAnalysis';

/** The native calls the service uses; injectable so tests can run it without the module. */
export type AnalysisNative = Pick<
    NonNullable<typeof ZiboMediaAnalysis>,
    | 'deviceProfile' | 'probe' | 'fileStat' | 'checkSupport' | 'decodeTest' | 'measureLoudness' | 'cancel' | 'setKeepScreenOn'
    | 'startBackgroundWork' | 'updateBackgroundWork' | 'stopBackgroundWork' | 'addListener'
>;

/** Decode tests a background run does before stopping (each costs a few seconds of decoding). */
export const BACKGROUND_DECODE_BUDGET = 25;
/** Wait after a scan finishes before starting, so the scan's own trailing work settles first. */
export const POST_SCAN_DELAY_MS = 3000;
/** Retry delay after the system took a decoder away (usually the app went to the background). */
export const RECLAIM_RETRY_MS = 5 * 60_000;
/** Results are written to the store in batches of this many items (or at the end of a stage). */
const FLUSH_EVERY = 20;
/** The screen-off notification's progress is updated at most this often (and on a stage change). */
const NOTIFY_EVERY_MS = 2000;
const NOTIFICATION_TITLE = 'Analysing your library';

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
    /** This run may hold the device (screen-off setting on); cleared once a hold was refused. */
    private mayHold = false;
    /** The device is held (foreground service running) for the current run. */
    private holding = false;
    /** Settled when the hold ends; what the headless task waits on. */
    private holdWaiters: (() => void)[] = [];
    private lastNotified = { at: 0, stage: null as AnalysisStage | null };
    private profile: string | null = null;
    /** Files whose loudness measurement failed this session; not retried until the app restarts. */
    private readonly loudnessFailed = new Set<string>();
    private readonly progress = createThrottledDispatcher((p: typeof IDLE_ANALYSIS_PROGRESS) => {
        librarySink.dispatch(setAnalysisProgress(p));
    }, 250);

    constructor(private readonly native: AnalysisNative | null) {
        native?.addListener('onBackgroundWorkStop', () => {
            logger.log(TAG, 'Stopped from the notification');
            this.stop();
        });
    }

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

    /**
     * What the headless task (`BACKGROUND_TASK_KEY`, registered in wireServices) waits on:
     * resolves when the current hold ends, at once when nothing is held.
     */
    whileHoldingDevice(): Promise<void> {
        if (!this.holding) return Promise.resolve();
        return new Promise((resolve) => this.holdWaiters.push(resolve));
    }

    /**
     * Holds the device for the rest of the run (screen-off setting): called when a stage has work,
     * so a run with nothing to do never flashes a notification. If the system refuses, a
     * foreground run falls back to keeping the screen on.
     */
    private holdDevice(content: BackgroundWorkContent, foreground: boolean): void {
        if (!this.native || !this.mayHold || this.holding) return;
        let started = false;
        try {
            started = this.native.startBackgroundWork(content);
        } catch (e) {
            logger.warn(TAG, 'startBackgroundWork threw', e);
        }
        if (started) {
            this.holding = true;
            this.lastNotified = { at: Date.now(), stage: null };
            logger.log(TAG, 'Holding the device so the run keeps going with the screen off');
            return;
        }
        this.mayHold = false;
        logger.warn(TAG, `The system refused the analysis service${foreground ? '; keeping the screen on instead' : ''}`);
        if (foreground) this.setKeepScreenOn(true);
    }

    private releaseDevice(): void {
        this.mayHold = false;
        if (!this.holding) return;
        this.holding = false;
        try {
            this.native?.stopBackgroundWork();
        } catch (e) {
            logger.warn(TAG, 'stopBackgroundWork threw', e);
        }
        for (const resolve of this.holdWaiters.splice(0)) resolve();
    }

    /** Notification text for a stage: "Checking playback: 120 of 480 · about 20 min left". */
    private static notificationText(stage: AnalysisStage, done: number, total: number, remainingMs: number | null): string {
        return `${ANALYSIS_STAGE_LABELS[stage]}: ${done} of ${total}${remainingMs !== null ? ` · ${formatEstimate(remainingMs)} left` : ''}`;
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
        this.mayHold = librarySink.getState().settingsReducer.libraryAnalysisScreenOff ?? true;
        if (foreground && !this.mayHold) this.setKeepScreenOn(true);
        const started = Date.now();
        let reclaimed = false;
        try {
            const profile = await this.deviceProfile();
            if (!profile) return;
            librarySink.dispatch(retainPlaybackChecksFor(profile));

            const parts = librarySink.getState().settingsReducer.libraryAnalysis;
            await this.runProbes(native, foreground);
            await this.runChecks(native, profile, foreground);
            // Decode tests first: they're cheap (seconds) and a file that fails one is skipped by the
            // loudness stage (~25 s each), since it will be handed to another app anyway.
            if (parts?.compatibility) reclaimed = await this.runDecodeTests(native, profile, foreground);
            if (parts?.normalisation && !reclaimed) await this.runLoudness(native, foreground);
            logger.log(TAG, `Run finished in ${Math.round((Date.now() - started) / 1000)} s`);
        } catch (e) {
            if (e instanceof StopRun) logger.log(TAG, 'Run stopped');
            else logger.error(TAG, 'Run failed', e);
        } finally {
            this.running = false;
            this.releaseDevice();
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

    private planLoudness(): LoudnessJob[] {
        const lib = this.state();
        const language = librarySink.getState().settingsReducer.videoAudioLanguage ?? null;
        return planLoudnessWork(
            { ...lib, probes: lib.probes ?? {}, playbackChecks: lib.playbackChecks ?? {}, loudness: lib.loudness ?? {} },
            this.profile,
            language,
            this.loudnessFailed,
        );
    }

    /** Items per stage still to run after the current one, for the time left (only the parts that are on). */
    private laterCounts(from: AnalysisStage): Partial<Record<AnalysisStage, number>> {
        const parts = librarySink.getState().settingsReducer.libraryAnalysis;
        const work = workCounts(this.plan());
        const all: Partial<Record<AnalysisStage, number>> = {
            check: work.check,
            loudness: parts?.normalisation ? loudnessMeasurements(this.planLoudness()) : 0,
            decode: parts?.compatibility ? work.decode : 0,
        };
        const later: Partial<Record<AnalysisStage, number>> = {};
        const order: AnalysisStage[] = ['probe', 'check', 'decode', 'loudness'];
        for (const stage of order.slice(order.indexOf(from) + 1)) later[stage] = all[stage];
        return later;
    }

    private checkpoint(): void {
        if (this.stopRequested || this.pauses.size > 0) throw new StopRun();
    }

    /** Publishes progress, with time left for this and the later stages. */
    private report(stage: AnalysisStage, done: number, total: number, foreground: boolean, laterCounts: Partial<Record<AnalysisStage, number>>): void {
        const timings = librarySink.getState().settingsReducer.libraryAnalysisTimings;
        const remainingMs = estimateMs({ ...laterCounts, [stage]: total - done }, timings, this.profile);
        this.progress.throttled({ running: true, stage, done, total, remainingMs, foreground });
        const content = { title: NOTIFICATION_TITLE, text: LibraryAnalysisService.notificationText(stage, done, total, remainingMs), done, total };
        if (!this.holding) {
            this.holdDevice(content, foreground);
            return;
        }
        // No timer: a held run reports at least once per item, which is often enough.
        const now = Date.now();
        if (stage === this.lastNotified.stage && now - this.lastNotified.at < NOTIFY_EVERY_MS) return;
        this.lastNotified = { at: now, stage };
        try {
            this.native?.updateBackgroundWork(content);
        } catch (e) {
            logger.warn(TAG, 'updateBackgroundWork failed', e);
        }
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
        let batch: ProbeMap = {};
        await this.stage('probe', work.probe, foreground, work.probe.length > 0 ? this.laterCounts('probe') : {}, async (file) => {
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
        await this.stage('check', work.check, foreground, work.check.length > 0 ? this.laterCounts('check') : {}, async (file) => {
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

    /**
     * Measures loudness (M5): the jobs `planLoudnessWork` lists, one measurement at a time. A file
     * whose size or date changed since its probe is re-probed instead (its stored facts are stale)
     * and measured on a later run. A failed or silent measurement is not retried this session.
     */
    private async runLoudness(native: AnalysisNative, foreground: boolean): Promise<void> {
        let budget = foreground ? Infinity : BACKGROUND_LOUDNESS_BUDGET;
        // A season's probe set resolves it; the next plan then has its inherit (free) or
        // episode-by-episode jobs, so plan again until nothing changes or the budget is spent.
        for (let pass = 0; pass < 4; pass++) {
            const jobs = this.planLoudness();
            if (jobs.length === 0) return;
            // Budget whole jobs, so a season's probe set or a book is never split across runs.
            const chosen: LoudnessJob[] = [];
            for (const job of jobs) {
                const cost = jobMeasurements(job);
                if (cost > budget) break;
                chosen.push(job);
                budget -= cost;
            }
            if (chosen.length === 0) {
                logger.log(TAG, `Loudness budget reached; ${jobs.length} item(s) left for later runs`);
                return;
            }
            const stored = await this.loudnessPass(native, chosen, foreground);
            if (stored === 0) return;
        }
    }

    /** Runs `jobs` (flattened to one measurement per step) and stores what they resolve to. Returns entries stored. */
    private async loudnessPass(native: AnalysisNative, jobs: readonly LoudnessJob[], foreground: boolean): Promise<number> {
        type Step = { job: LoudnessJob; file?: LoudnessFile; last: boolean };
        const steps: Step[] = [];
        for (const job of jobs) {
            const files = job.kind === 'item' ? [job.file] : job.kind === 'group' ? job.probeSet.map((m) => m.file) : job.kind === 'book' ? job.files : [];
            if (files.length === 0) steps.push({ job, last: true });
            files.forEach((file, i) => steps.push({ job, file, last: i === files.length - 1 }));
        }
        const results = new Map<string, FileLoudness | null>();
        let batch: LoudnessMap = {};
        let probeBatch: ProbeMap = {};
        let stored = 0;
        // The stage helper walks a list for progress and timing; inherit steps measure nothing and aren't timed.
        const items: AnalysisFile[] = steps.map((st) => ({ parsedPath: st.file?.parsedPath ?? '', uri: st.file?.uri ?? '', kind: 'video', decodeTest: false }));
        let i = 0;
        await this.stage('loudness', items, foreground, this.laterCounts('loudness'), async () => {
            const step = steps[i++];
            let counted = false;
            if (step.file) {
                const file = step.file;
                const measured = await this.measureOne(native, file, (p) => { probeBatch[file.parsedPath] = p; });
                if (measured !== undefined) {
                    results.set(file.parsedPath, measured);
                    counted = measured !== null;
                }
            }
            if (step.last) {
                const entries = this.resolveJob(step.job, results);
                stored += Object.keys(entries).length;
                Object.assign(batch, entries);
            }
            return counted;
        }, () => {
            if (Object.keys(probeBatch).length > 0) {
                librarySink.dispatch(setProbes(probeBatch));
                probeBatch = {};
            }
            if (Object.keys(batch).length === 0) return;
            librarySink.dispatch(setLoudnessEntries(batch));
            batch = {};
        });
        return stored;
    }

    /**
     * One measurement. Returns the loudness, null when it measured nothing usable (recorded as a
     * failure for this session), or undefined when it was skipped because the file changed (the
     * fresh probe goes to `onReprobe`).
     */
    private async measureOne(native: AnalysisNative, file: LoudnessFile, onReprobe: (p: NonNullable<ReturnType<typeof toMediaProbe>>) => void): Promise<FileLoudness | null | undefined> {
        try {
            const now = fingerprintOf(await native.fileStat(file.uri));
            if (now && file.fingerprint && now !== file.fingerprint) {
                logger.log(TAG, `${file.parsedPath} changed since it was probed; probing it again`);
                const fresh = toMediaProbe(await native.probe(file.uri), Date.now());
                if (fresh) onReprobe(fresh);
                return undefined;
            }
            const windows = sampleWindows(file.durationSeconds ?? 0);
            const result = await native.measureLoudness(file.uri, { audioTrack: file.track, windows });
            const measured = fileLoudness(result);
            if (!measured) {
                logger.warn(TAG, `Loudness of ${file.parsedPath} not measured: ${result.errorMessage ?? 'silent'}`);
                this.loudnessFailed.add(file.parsedPath);
            }
            return measured;
        } catch (e) {
            if (LibraryAnalysisService.isCancel(e)) throw new StopRun();
            logger.warn(TAG, `Loudness of ${file.parsedPath} threw`, e);
            this.loudnessFailed.add(file.parsedPath);
            return null;
        }
    }

    /** The entries a finished job stores (from this run's `results`, and what was stored before). */
    private resolveJob(job: LoudnessJob, results: ReadonlyMap<string, FileLoudness | null>): LoudnessMap {
        const now = Date.now();
        const out: LoudnessMap = {};
        switch (job.kind) {
            case 'item': {
                const m = results.get(job.file.parsedPath);
                if (m) out[job.itemKey] = itemEntry(m, job.file, now, job.groupKey);
                break;
            }
            case 'group': {
                // Store the probe set now; the next plan sees the season resolved (inherit or measure each).
                for (const { itemKey, file } of job.probeSet) {
                    const m = results.get(file.parsedPath);
                    if (m) out[itemKey] = itemEntry(m, file, now, job.groupKey);
                }
                break;
            }
            case 'inherit':
                for (const { itemKey, file } of job.members) out[itemKey] = inheritedEntry(job.from, file, job.groupKey, now);
                break;
            case 'book': {
                const entry = bookEntry(job.files.map((f) => results.get(f.parsedPath) ?? null), job.files, now);
                if (entry) out[job.itemKey] = entry;
                break;
            }
        }
        return out;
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
            await this.stage('decode', files, foreground, this.laterCounts('decode'), async (file) => {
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
