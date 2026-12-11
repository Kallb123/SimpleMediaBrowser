/**
 * Analysis lab: the on-device half of the M0 feasibility spike (docs/library-analysis-m0.md).
 *
 * Runs the native probe / checkSupport / decodeTest / loudness meters over test folders the user
 * picks, cross-checks the verdicts against expo-video, runs a volume-readback test, compares loudness
 * with a desktop reference and exports a JSON + CSV report. A developer tool: state is local to the
 * screen (no Redux) and nothing in the library is changed.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Switch, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Directory, File } from 'expo-file-system';
import * as DocumentPicker from 'expo-document-picker';
import Constants from 'expo-constants';
import { VideoView, useVideoPlayer, type VideoPlayer } from 'expo-video';
import { createAudioPlayer, type AudioPlayer } from 'expo-audio';
import { ThemedText } from '@/components/ThemedText';
import { ThemedTextInput } from '@/components/ThemedTextInput';
import { ThemedView } from '@/components/ThemedView';
import { OptionSheet } from '@/components/OptionSheet';
import { useTheme } from '@/hooks/use-theme';
import { useColorScheme } from '@/hooks/useColorScheme';
import { logger } from '@/scripts/Logger';
import { ZiboMediaAnalysis, type DeviceProfile } from '@modules/zibo-media-analysis';
import {
    FLOOR_AUDIOBOOK_LUFS,
    FLOOR_VIDEO_LUFS,
    MANUAL_OBSERVATION_LABELS,
    METER_SLOTS,
    appendVolumeSample,
    addVolumeNote,
    compareLiveVsFacts,
    compareManual,
    comparePlayer,
    defaultAudioTrack,
    selectedTrack,
    floorVolume,
    autoTarget,
    AUTO_TARGET_MIN_ITEMS,
    type AutoTarget,
    parseReference,
    predictOutcome,
    predictedFor,
    referenceFor,
    reportToCsv,
    sampleWindows,
    summarizeReport,
    worstSeverity,
    type DesktopReference,
    type LabFileResult,
    type LabReport,
    type ManualObservation,
    type MeterSlot,
    type PlayerObservation,
    type VolumeTestLog,
} from '@/scripts/analysisLab';

const TAG = 'AnalysisLab';
const VIDEO_EXTS = ['mkv', 'mp4', 'm4v', 'webm', 'avi', 'mov', 'ts', 'm2ts', 'wmv'];
const AUDIO_EXTS = ['mp3', 'm4a', 'm4b', 'aac', 'flac', 'ogg', 'opus', 'wav'];
const PLAYER_TIMEOUT_MS = 15000;
const DIVIDER = 'rgba(128,128,128,0.35)';

type MediaKind = 'video' | 'audio';
interface LabInputFile { name: string; uri: string; sizeBytes?: number; kind: MediaKind }
interface LabFolder { uri: string; label: string; files: LabInputFile[] }
interface Stages {
    decode: boolean;
    ebur128Sampled: boolean;
    ebur128Full: boolean;
    ffmpegSampled: boolean;
    ffmpegFull: boolean;
    truePeak: boolean;
    player: boolean;
}
type VolumeChoice = '1' | '0.5' | 'floor' | 'auto';

// ─── helpers ─────────────────────────────────────────────────────────────────

function safeDecode(s: string): string {
    try { return decodeURIComponent(s); } catch { return s; }
}

function nameFromUri(uri: string): string {
    const decoded = safeDecode(uri);
    return decoded.substring(decoded.lastIndexOf('/') + 1);
}

function kindOfName(name: string): MediaKind | null {
    const dot = name.lastIndexOf('.');
    if (dot < 0) return null;
    const ext = name.substring(dot + 1).toLowerCase();
    if (VIDEO_EXTS.includes(ext)) return 'video';
    if (AUDIO_EXTS.includes(ext)) return 'audio';
    return null;
}

/** The ebur128 measurement the volume test uses for a file (full if run, else sampled), or null. */
function measuredLufs(r: LabFileResult): number | null {
    const e = r.loudness.ebur128Full ?? r.loudness.ebur128Sampled;
    return e?.ok ? e.integratedLufs : null;
}

function floorFor(kind: MediaKind): number {
    return kind === 'audio' ? FLOOR_AUDIOBOOK_LUFS : FLOOR_VIDEO_LUFS;
}

/** The plan's auto target for one kind, from every file of that kind measured in this run. */
function autoTargetFor(results: readonly LabFileResult[], kind: MediaKind): AutoTarget {
    const values = results.filter(r => kindOfName(r.filename) === kind).map(measuredLufs);
    return autoTarget(values, floorFor(kind));
}

/** The target LUFS a volume preset aims for, or null for a fixed volume. */
function presetTarget(choice: VolumeChoice, results: readonly LabFileResult[], kind: MediaKind): number | null {
    if (choice === 'floor') return floorFor(kind);
    if (choice === 'auto') return autoTargetFor(results, kind).targetLufs;
    return null;
}

function errMsg(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

function isCancelled(e: unknown): boolean {
    return (e as { code?: string } | null)?.code === 'ERR_CANCELLED' || /ERR_CANCELLED/.test(errMsg(e));
}

const yieldUi = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** Screen locks mid-run can lose the decoder, so a run keeps the screen on. Older builds lack it. */
function keepScreenOn(mod: NonNullable<typeof ZiboMediaAnalysis>, on: boolean) {
    try { mod.setKeepScreenOn?.(on); } catch (e) { logger.warn(TAG, `setKeepScreenOn failed: ${errMsg(e)}`); }
}

function fmtDuration(s: number | undefined): string {
    if (s === undefined || !Number.isFinite(s)) return '?';
    const total = Math.round(s);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = total % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

function fmtNum(n: number | null | undefined, digits = 1): string {
    return typeof n === 'number' && Number.isFinite(n) ? n.toFixed(digits) : '–';
}

/** Lists media files directly inside a picked directory and one level of subfolders. */
function listMediaFiles(dir: Directory): LabInputFile[] {
    const out: LabInputFile[] = [];
    const add = (f: File) => {
        const name = nameFromUri(f.uri);
        const kind = kindOfName(name);
        if (!kind) return;
        let sizeBytes: number | undefined;
        try { sizeBytes = f.size; } catch { sizeBytes = undefined; }
        out.push({ name, uri: f.uri, sizeBytes, kind });
    };
    const scan = (d: Directory, depth: number) => {
        let entries: (Directory | File)[] = [];
        try { entries = d.list(); } catch (e) { logger.warn(TAG, `Could not list ${safeDecode(d.uri)}: ${errMsg(e)}`); }
        for (const entry of entries) {
            if (entry instanceof File) add(entry);
            else if (entry instanceof Directory && depth < 1) scan(entry, depth + 1);
        }
    };
    scan(dir, 0);
    return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Waits for expo-video to load a source (or fail, or time out) and records what it reports. */
/** How long the cross-check plays a loaded file (muted) to see that playback really starts. */
const PLAY_CHECK_MS = 6000;
/** Playback counts as started once the position has moved this far past where it began. */
const PLAY_ADVANCE_S = 0.5;

/**
 * Loads `uri` into the muted cross-check player and reports what expo-video saw. A file can load
 * (its tracks are listed) and still fail once the decoders start, so after the load it also plays
 * for up to PLAY_CHECK_MS and records whether the position advanced or the player errored.
 */
async function observePlayer(player: VideoPlayer, uri: string): Promise<PlayerObservation> {
    const empty = { videoTracks: [], audioTrackCount: 0, subtitleTrackCount: 0 };
    let obs: PlayerObservation;
    try {
        obs = await new Promise<PlayerObservation>(resolve => {
            let done = false;
            let loaded: PlayerObservation | null = null;
            let subs: { remove(): void }[] = [];
            let poll: ReturnType<typeof setInterval> | undefined;
            let playTimer: ReturnType<typeof setTimeout> | undefined;
            let startPos = 0;
            const timer = setTimeout(() => finish({ loaded: false, timedOut: true, error: 'timed out', ...empty }), PLAYER_TIMEOUT_MS);
            function finish(o: PlayerObservation) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                if (playTimer) clearTimeout(playTimer);
                if (poll) clearInterval(poll);
                subs.forEach(sub => sub.remove());
                resolve(o);
            }
            subs = [
                player.addListener('sourceLoad', e => {
                    if (done || loaded) return;
                    clearTimeout(timer);
                    loaded = {
                        loaded: true,
                        videoTracks: e.availableVideoTracks.map(t => ({ mimeType: t.mimeType ?? undefined, isSupported: t.isSupported })),
                        audioTrackCount: e.availableAudioTracks.length,
                        subtitleTrackCount: e.availableSubtitleTracks.length,
                        durationSeconds: Number.isFinite(e.duration) ? e.duration : undefined,
                    };
                    const current = loaded;
                    try {
                        startPos = player.currentTime;
                        player.play();
                    } catch (err) {
                        finish({ ...current, played: false, playbackError: errMsg(err) });
                        return;
                    }
                    poll = setInterval(() => {
                        try {
                            if (player.currentTime - startPos >= PLAY_ADVANCE_S) finish({ ...current, played: true });
                        } catch { /* player released: the timer below settles it */ }
                    }, 250);
                    playTimer = setTimeout(() => finish({ ...current, played: false }), PLAY_CHECK_MS);
                }),
                player.addListener('statusChange', e => {
                    if (e.status !== 'error') return;
                    const message = e.error?.message ?? 'player error';
                    if (loaded) finish({ ...loaded, played: false, playbackError: message });
                    else finish({ loaded: false, error: message, ...empty });
                }),
            ];
            player.replaceAsync({ uri }).catch(err => finish({ loaded: false, error: errMsg(err), ...empty }));
        });
    } finally {
        try {
            player.pause();
            await player.replaceAsync(null);
        } catch { /* releasing the source is best effort */ }
    }
    return obs;
}

async function writeToDir(dir: Directory, filename: string, content: string, mime: string): Promise<void> {
    const file = dir.createFile(filename, mime);
    file.write(content);
}

// ─── small UI pieces ─────────────────────────────────────────────────────────

function Card({ children, style }: { children: React.ReactNode; style?: object }) {
    const theme = useTheme();
    return <View style={[styles.card, { backgroundColor: theme.backgroundElement }, style]}>{children}</View>;
}

function Heading({ children }: { children: string }) {
    const theme = useTheme();
    return <ThemedText style={[styles.heading, { color: theme.textSecondary }]} accessibilityRole="header">{children}</ThemedText>;
}

function Btn({ title, onPress, disabled, danger }: { title: string; onPress: () => void; disabled?: boolean; danger?: boolean }) {
    const theme = useTheme();
    return (
        <TouchableOpacity
            style={[styles.btn, { backgroundColor: theme.backgroundSelected }, disabled && styles.disabled]}
            onPress={onPress}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityState={{ disabled: !!disabled }}
        >
            <ThemedText style={[styles.btnText, danger && styles.dangerText]}>{title}</ThemedText>
        </TouchableOpacity>
    );
}

function ToggleRow({ label, description, value, onChange, disabled }: {
    label: string; description?: string; value: boolean; onChange: (v: boolean) => void; disabled?: boolean;
}) {
    return (
        <TouchableOpacity
            style={[styles.toggleRow, disabled && styles.disabled]}
            onPress={() => onChange(!value)}
            disabled={disabled}
            accessibilityRole="switch"
            accessibilityState={{ checked: value, disabled: !!disabled }}
        >
            <View style={styles.flex}>
                <ThemedText>{label}</ThemedText>
                {description ? <ThemedText style={styles.small}>{description}</ThemedText> : null}
            </View>
            <Switch value={value} onValueChange={onChange} disabled={disabled} />
        </TouchableOpacity>
    );
}

// ─── screen ──────────────────────────────────────────────────────────────────

export default function AnalysisLabScreen() {
    const insets = useSafeAreaInsets();
    const theme = useTheme();
    const isDark = useColorScheme() === 'dark';
    const errorColor = isDark ? '#FF6B6B' : '#CC0000';
    const warnColor = isDark ? '#FFD93D' : '#996600';
    const appVersion = Constants.expoConfig?.version ?? 'unknown';

    const [device, setDevice] = useState<DeviceProfile | null>(null);
    const [deviceError, setDeviceError] = useState<string | null>(null);
    const [showDecoders, setShowDecoders] = useState(false);
    const [folders, setFolders] = useState<LabFolder[]>([]);
    const [stages, setStages] = useState<Stages>({
        decode: true, ebur128Sampled: true, ebur128Full: false, ffmpegSampled: false, ffmpegFull: false, truePeak: false, player: true,
    });
    const [results, setResults] = useState<LabFileResult[]>([]);
    const [running, setRunning] = useState(false);
    const [progress, setProgress] = useState('');
    const [reference, setReference] = useState<DesktopReference | null>(null);
    const [manualFor, setManualFor] = useState<number | null>(null);
    const [volumeTests, setVolumeTests] = useState<VolumeTestLog[]>([]);

    // Volume test state.
    const [vtIndex, setVtIndex] = useState<number | null>(null);
    const [vtChoice, setVtChoice] = useState<VolumeChoice>('1');
    const [vtActive, setVtActive] = useState(false);
    const [vtLive, setVtLive] = useState<{ volume: number; playing: boolean } | null>(null);
    const [vtLog, setVtLog] = useState<VolumeTestLog | null>(null);
    const [vtNote, setVtNote] = useState('');

    const cancelRef = useRef(false);
    const vtLogRef = useRef<VolumeTestLog | null>(null);
    const vtStartRef = useRef(0);
    const vtTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const vtAudioRef = useRef<AudioPlayer | null>(null);
    const vtKindRef = useRef<MediaKind>('video');

    // Player for the expo-video cross-check (muted; the small view only exists so surfaces do).
    const checkPlayer = useVideoPlayer(null, p => { p.muted = true; });
    // Player for the volume test on video files (audible, visible).
    const volumePlayer = useVideoPlayer(null, p => { p.keepScreenOnWhilePlaying = true; });

    // Device profile.
    useEffect(() => {
        if (!ZiboMediaAnalysis) return;
        let alive = true;
        ZiboMediaAnalysis.deviceProfile()
            .then(p => { if (alive) { setDevice(p); logger.log(TAG, `Device: ${p.manufacturer} ${p.model} SDK ${p.sdkInt} Media3 ${p.media3Version} ffmpeg=${p.ffmpegAvailable} hash=${p.profileHash}`); } })
            .catch(e => { if (alive) setDeviceError(errMsg(e)); logger.error(TAG, `deviceProfile failed: ${errMsg(e)}`); });
        return () => { alive = false; };
    }, []);

    // Release everything on unmount.
    useEffect(() => {
        return () => {
            cancelRef.current = true;
            if (vtTimerRef.current) clearInterval(vtTimerRef.current);
            try { vtAudioRef.current?.remove(); } catch { /* already released */ }
            vtAudioRef.current = null;
            try { ZiboMediaAnalysis?.cancel(); } catch { /* nothing running */ }
            if (ZiboMediaAnalysis) keepScreenOn(ZiboMediaAnalysis, false);
        };
    }, []);

    const allFiles = useMemo(() => folders.flatMap(f => f.files.map(file => ({ folder: f, file }))), [folders]);

    const report = useMemo<LabReport>(() => ({
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        appVersion,
        device,
        files: results,
        volumeTests,
        reference: reference ? { generatedAt: reference.generatedAt, fileCount: Object.keys(reference.files).length } : undefined,
    }), [appVersion, device, results, volumeTests, reference]);
    const summary = useMemo(() => summarizeReport(report, reference), [report, reference]);

    // ── folders ──

    const addFolder = useCallback(async () => {
        try {
            const dir = await Directory.pickDirectoryAsync();
            const files = listMediaFiles(dir);
            const label = safeDecode(dir.uri).split(/[/:]/).filter(Boolean).pop() ?? 'folder';
            setFolders(prev => prev.some(f => f.uri === dir.uri) ? prev : [...prev, { uri: dir.uri, label, files }]);
            logger.log(TAG, `Added test folder "${label}" with ${files.length} media files`);
            if (files.length === 0) Alert.alert('No media files', 'No supported media files were found directly in that folder or one level below it.');
        } catch (e) {
            logger.warn(TAG, `Folder pick cancelled or failed: ${errMsg(e)}`);
        }
    }, []);

    const setLabel = (uri: string, label: string) => setFolders(prev => prev.map(f => f.uri === uri ? { ...f, label } : f));
    const removeFolder = (uri: string) => setFolders(prev => prev.filter(f => f.uri !== uri));

    // ── run ──

    const cancelRun = useCallback(() => {
        cancelRef.current = true;
        try { ZiboMediaAnalysis?.cancel(); } catch (e) { logger.warn(TAG, `cancel failed: ${errMsg(e)}`); }
        setProgress('Cancelling…');
    }, []);

    const runAll = useCallback(async () => {
        const mod = ZiboMediaAnalysis;
        if (!mod || running || allFiles.length === 0) return;
        stopVolumeTestRef.current?.();
        cancelRef.current = false;
        setRunning(true);
        keepScreenOn(mod, true);
        const previousManual = new Map(results.map(r => [r.uri, r.manual]));
        const current: LabFileResult[] = allFiles.map(({ folder, file }) => ({
            folderLabel: folder.label, filename: file.name, uri: file.uri, sizeBytes: file.sizeBytes,
            loudness: {}, manual: previousManual.get(file.uri) ?? 'not-tested', errors: [],
        }));
        setResults(current.map(r => ({ ...r })));
        logger.log(TAG, `Run started: ${current.length} files, stages ${JSON.stringify(stages)}`);

        for (let i = 0; i < allFiles.length && !cancelRef.current; i++) {
            const { file } = allFiles[i];
            const res = current[i];
            const publish = () => setResults(prev => {
                const next = prev.slice();
                next[i] = { ...res, loudness: { ...res.loudness }, errors: [...res.errors] };
                return next;
            });
            const step = async <T,>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
                if (cancelRef.current) return undefined;
                setProgress(`${i + 1}/${allFiles.length} · ${file.name} · ${label}`);
                await yieldUi();
                try {
                    return await fn();
                } catch (e) {
                    if (!isCancelled(e)) {
                        res.errors.push(`${label}: ${errMsg(e)}`);
                        logger.warn(TAG, `${file.name}: ${label} failed: ${errMsg(e)}`);
                    }
                    return undefined;
                } finally {
                    publish();
                }
            };

            const probe = await step('probing', () => mod.probe(file.uri));
            res.probe = probe;
            if (probe?.ok && probe.tracks.length > 0) {
                const support = await step('checking support', () => mod.checkSupportLive(file.uri, probe.tracks));
                res.support = support;
                // Decode-test the tracks the player will actually try (none when nothing is playable:
                // the verdict already says so), and measure the audio the player will play, else the
                // default (the FFmpeg meter can still measure tracks this device can't decode).
                const testAudio = selectedTrack(probe, support?.live, 'audio');
                const testVideo = selectedTrack(probe, support?.live, 'video');
                const audioTrack = testAudio ?? defaultAudioTrack(probe);
                if (stages.decode && (testAudio !== undefined || testVideo !== undefined)) {
                    res.decodeTest = await step('decode test', () => mod.decodeTest(file.uri, { audioTrack: testAudio, videoTrack: testVideo }));
                }
                if (audioTrack !== undefined) {
                    const windows = sampleWindows(probe.durationSeconds ?? 0);
                    const measure = async (slot: MeterSlot, label: string, sampled: boolean, ffmpeg: boolean) => {
                        const options = { audioTrack, windows: sampled ? windows : undefined, truePeak: stages.truePeak };
                        const r = await step(`measuring (${label})`, () => ffmpeg ? mod.measureLoudnessFfmpeg(file.uri, options) : mod.measureLoudness(file.uri, options));
                        if (r) res.loudness[slot] = r;
                    };
                    if (stages.ebur128Sampled) await measure('ebur128Sampled', 'ebur128 sampled', true, false);
                    if (stages.ebur128Full) await measure('ebur128Full', 'ebur128 full', false, false);
                    if (stages.ffmpegSampled && device?.ffmpegAvailable) await measure('ffmpegSampled', 'FFmpeg sampled', true, true);
                    if (stages.ffmpegFull && device?.ffmpegAvailable) await measure('ffmpegFull', 'FFmpeg full', false, true);
                } else {
                    res.errors.push('no audio track: loudness not measured');
                }
            }
            if (stages.player && file.kind === 'video') {
                res.player = await step('player cross-check', () => observePlayer(checkPlayer, file.uri));
            }
            if (probe) res.predicted = predictOutcome(probe, res.support, res.decodeTest);
            publish();
        }

        const cancelled = cancelRef.current;
        keepScreenOn(mod, false);
        setRunning(false);
        setProgress(cancelled ? 'Cancelled.' : `Done: ${current.length} files.`);
        logger.log(TAG, cancelled ? 'Run cancelled' : 'Run finished');
        if (!cancelled) logger.log(TAG, `Summary: ${JSON.stringify(summarizeReport({ schemaVersion: 1, createdAt: '', appVersion, device, files: current, volumeTests: [] }, reference))}`);
    }, [allFiles, running, stages, device, checkPlayer, results, reference, appVersion]);

    // ── manual observation ──

    const setManual = (index: number, manual: ManualObservation) => {
        setResults(prev => prev.map((r, i) => i === index ? { ...r, manual } : r));
        setManualFor(null);
    };

    // ── volume test ──

    const stopVolumeTestRef = useRef<(() => void) | null>(null);

    const stopVolumeTest = useCallback(() => {
        if (vtTimerRef.current) { clearInterval(vtTimerRef.current); vtTimerRef.current = null; }
        const log = vtLogRef.current;
        try {
            if (vtKindRef.current === 'video') {
                volumePlayer.pause();
                void volumePlayer.replaceAsync(null).catch(() => undefined);
            } else {
                vtAudioRef.current?.pause();
                vtAudioRef.current?.remove();
                vtAudioRef.current = null;
            }
        } catch (e) { logger.warn(TAG, `Stopping the volume test player failed: ${errMsg(e)}`); }
        if (log) {
            setVolumeTests(prev => [...prev, { ...log, samples: [...log.samples], notes: [...log.notes] }]);
            logger.log(TAG, `Volume test for ${log.filename} stopped: ${log.samples.length} samples, ${log.notes.length} notes`);
        }
        vtLogRef.current = null;
        setVtActive(false);
        setVtLive(null);
    }, [volumePlayer]);
    stopVolumeTestRef.current = stopVolumeTest;

    const startVolumeTest = useCallback(async () => {
        if (vtIndex === null || vtActive || running) return;
        const target = results[vtIndex];
        if (!target) return;
        const kind: MediaKind = kindOfName(target.filename) ?? 'video';
        const measured = measuredLufs(target);
        const targetLufs = presetTarget(vtChoice, results, kind);
        let volume = targetLufs !== null ? (measured !== null ? floorVolume(measured, targetLufs) : 1) : Number(vtChoice);
        volume = Math.min(1, Math.max(0, volume));
        const notes: string[] = [];
        if (vtChoice === 'auto') {
            const t = autoTargetFor(results, kind);
            notes.push(`auto target ${t.targetLufs.toFixed(2)} LUFS (${t.basis}, P10 ${t.p10 === null ? 'n/a' : t.p10.toFixed(2)}, ${t.count} measured)`);
        }
        const log: VolumeTestLog = { filename: target.filename, kind, requestedVolume: volume, startedAt: new Date().toISOString(), samples: [], notes };
        vtLogRef.current = log;
        vtKindRef.current = kind;
        vtStartRef.current = Date.now();
        setVtLog({ ...log });
        setVtActive(true);
        logger.log(TAG, `Volume test: ${target.filename} (${kind}) at volume ${volume.toFixed(3)}${notes.length ? ` · ${notes.join(' · ')}` : ''}`);
        try {
            if (kind === 'video') {
                await volumePlayer.replaceAsync({ uri: target.uri });
                volumePlayer.muted = false;
                volumePlayer.volume = volume;
                volumePlayer.play();
            } else {
                const p = createAudioPlayer(target.uri);
                vtAudioRef.current = p;
                p.volume = volume;
                p.play();
            }
        } catch (e) {
            log.notes.push(`failed to start: ${errMsg(e)}`);
            logger.error(TAG, `Volume test start failed: ${errMsg(e)}`);
        }
        const poll = () => {
            const l = vtLogRef.current;
            if (!l) return;
            const p = vtKindRef.current === 'video' ? volumePlayer : vtAudioRef.current;
            if (!p) return;
            let sample: { volume: number; playing: boolean };
            try { sample = { volume: Math.round(p.volume * 10000) / 10000, playing: p.playing }; } catch { return; }
            setVtLive(sample);
            if (appendVolumeSample(l, { t: (Date.now() - vtStartRef.current) / 1000, ...sample })) {
                setVtLog({ ...l, samples: [...l.samples], notes: [...l.notes] });
            }
        };
        poll();
        vtTimerRef.current = setInterval(poll, 1000);
    }, [vtIndex, vtActive, running, results, vtChoice, volumePlayer]);

    const addNote = () => {
        const l = vtLogRef.current;
        if (!l || !vtNote.trim()) return;
        addVolumeNote(l, (Date.now() - vtStartRef.current) / 1000, vtNote);
        setVtLog({ ...l, samples: [...l.samples], notes: [...l.notes] });
        setVtNote('');
    };

    // ── reference and export ──

    const loadReference = useCallback(async () => {
        try {
            const picked = await DocumentPicker.getDocumentAsync({ type: 'application/json', copyToCacheDirectory: true });
            if (picked.canceled || !picked.assets?.[0]) return;
            const text = await new File(picked.assets[0].uri).text();
            const ref = parseReference(JSON.parse(text));
            setReference(ref);
            logger.log(TAG, `Loaded desktop reference with ${Object.keys(ref.files).length} files (${ref.generatedAt ?? 'no date'})`);
        } catch (e) {
            logger.error(TAG, `Loading reference failed: ${errMsg(e)}`);
            Alert.alert('Could not load reference', errMsg(e));
        }
    }, []);

    const exportReport = useCallback(async () => {
        try {
            const dir = await Directory.pickDirectoryAsync();
            const model = (device?.model ?? 'unknown').replace(/[^A-Za-z0-9_-]+/g, '_');
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const base = `zibo-analysis-${model}-${stamp}`;
            const finalReport: LabReport = { ...report, createdAt: new Date().toISOString() };
            await writeToDir(dir, `${base}.json`, JSON.stringify({ ...finalReport, summary: summarizeReport(finalReport, reference) }, null, 2), 'application/json');
            await writeToDir(dir, `${base}.csv`, reportToCsv(finalReport, reference), 'text/csv');
            logger.log(TAG, `Exported ${base}.json and .csv`);
            logger.log(TAG, `Summary: ${JSON.stringify(summarizeReport(finalReport, reference))}`);
            Alert.alert('Exported', `${base}.json and ${base}.csv written.`);
        } catch (e) {
            logger.error(TAG, `Export failed: ${errMsg(e)}`);
            Alert.alert('Export failed', errMsg(e));
        }
    }, [device, report, reference]);

    // ── render ──

    if (!ZiboMediaAnalysis) {
        return (
            <ThemedView style={[styles.screen, { paddingBottom: insets.bottom }]}>
                <View style={styles.content}>
                    <Card>
                        <ThemedText type="defaultSemiBold">Analysis module not available</ThemedText>
                        <ThemedText style={styles.small}>
                            This build has no analysis module. The lab needs an Android build that includes the local
                            zibo-media-analysis module (see docs/library-analysis-m0.md). Expo Go, web and the standard
                            build cannot run it, so nothing here will run.
                        </ThemedText>
                    </Card>
                </View>
            </ThemedView>
        );
    }

    const ffmpegOk = !!device?.ffmpegAvailable;
    const setStage = (key: keyof Stages) => (v: boolean) => setStages(prev => ({ ...prev, [key]: v }));
    const measuredFor = measuredLufs;

    return (
        <ThemedView style={styles.screen}>
            <ScrollView contentContainerStyle={[styles.content, { paddingBottom: 24 + insets.bottom }]} keyboardShouldPersistTaps="handled">
                {/* Device */}
                <Heading>Device</Heading>
                <Card>
                    {device ? (
                        <>
                            <ThemedText type="defaultSemiBold">{device.manufacturer} {device.model}</ThemedText>
                            <ThemedText style={styles.small}>
                                {`SDK ${device.sdkInt} · ABIs ${device.supportedAbis.join(', ')} · ${device.is64BitProcess ? '64' : '32'}-bit process\n`}
                                {`Media3 ${device.media3Version} · FFmpeg meter: ${device.ffmpegAvailable ? 'yes' : 'no'} · profile ${device.profileHash.slice(0, 10)}\n`}
                                {`HDR: ${device.display.hdrTypes.length ? device.display.hdrTypes.join(', ') : 'none'} · ${device.display.widthPx}×${device.display.heightPx} @ ${fmtNum(device.display.refreshRate, 0)} Hz\n`}
                                {`Decoders: ${device.decoders.length}`}
                            </ThemedText>
                            {device.audioOutputs.map((o, i) => (
                                <ThemedText key={i} style={styles.small}>
                                    {`Output ${o.type}${o.productName ? ` (${o.productName})` : ''}: ${o.encodings.length ? o.encodings.join(', ') : 'PCM/unknown'}`}
                                </ThemedText>
                            ))}
                            <Btn title={showDecoders ? 'Hide decoders' : 'Show decoders'} onPress={() => setShowDecoders(v => !v)} />
                            {showDecoders && device.decoders.map((d, i) => (
                                <ThemedText key={i} style={styles.mono}>
                                    {`${d.name} [${d.hardwareAccelerated === undefined ? '?' : d.hardwareAccelerated ? 'hw' : 'sw'}] ${d.types.join(', ')}`}
                                </ThemedText>
                            ))}
                        </>
                    ) : deviceError ? (
                        <ThemedText style={{ color: errorColor }}>deviceProfile failed: {deviceError}</ThemedText>
                    ) : (
                        <ActivityIndicator />
                    )}
                </Card>

                {/* Folders */}
                <Heading>Test folders</Heading>
                {folders.map(f => (
                    <Card key={f.uri}>
                        <ThemedTextInput value={f.label} onChangeText={t => setLabel(f.uri, t)} placeholder="Label (internal, microSD, network…)" editable={!running} />
                        <ThemedText style={styles.small}>
                            {`${f.files.length} files (${f.files.filter(x => x.kind === 'video').length} video, ${f.files.filter(x => x.kind === 'audio').length} audio)\n${safeDecode(f.uri)}`}
                        </ThemedText>
                        <Btn title="Remove folder" onPress={() => removeFolder(f.uri)} disabled={running} danger />
                    </Card>
                ))}
                <Btn title="Add test folder" onPress={addFolder} disabled={running} />

                {/* Stages */}
                <Heading>Stages</Heading>
                <Card>
                    <ToggleRow label="Decode test" value={stages.decode} onChange={setStage('decode')} disabled={running} />
                    <ToggleRow label="Loudness: ebur128, sampled" value={stages.ebur128Sampled} onChange={setStage('ebur128Sampled')} disabled={running} />
                    <ToggleRow label="Loudness: ebur128, full" description="Slow: decodes the whole audio track." value={stages.ebur128Full} onChange={setStage('ebur128Full')} disabled={running} />
                    <ToggleRow label="Loudness: FFmpeg, sampled" description={ffmpegOk ? undefined : 'This build has no FFmpeg meter.'} value={stages.ffmpegSampled} onChange={setStage('ffmpegSampled')} disabled={running || !ffmpegOk} />
                    <ToggleRow label="Loudness: FFmpeg, full" description={ffmpegOk ? 'Slow: decodes the whole audio track.' : 'This build has no FFmpeg meter.'} value={stages.ffmpegFull} onChange={setStage('ffmpegFull')} disabled={running || !ffmpegOk} />
                    <ToggleRow label="Measure true peak" description="Both meters. Slow (4× oversampling); only needed for boosting quiet items later." value={stages.truePeak} onChange={setStage('truePeak')} disabled={running} />
                    <ToggleRow label="Player cross-check (expo-video)" description="Video files only." value={stages.player} onChange={setStage('player')} disabled={running} />
                </Card>

                {/* Run */}
                <View style={styles.row}>
                    <Btn title={`Run (${allFiles.length} files)`} onPress={runAll} disabled={running || allFiles.length === 0 || !device} />
                    <Btn title="Cancel" onPress={cancelRun} disabled={!running} danger />
                </View>
                {progress ? <ThemedText style={styles.small}>{progress}</ThemedText> : null}
                <View style={styles.crossCheckView}>
                    <VideoView player={checkPlayer} style={styles.crossCheckVideo} nativeControls={false} />
                </View>

                {/* Reference */}
                <Heading>Desktop reference</Heading>
                <Btn title="Load desktop reference" onPress={loadReference} />
                {reference ? (
                    <ThemedText style={styles.small}>
                        {`${Object.keys(reference.files).length} files, generated ${reference.generatedAt ?? '?'}, ffmpeg ${reference.ffmpegVersion ?? '?'}`}
                    </ThemedText>
                ) : null}

                {/* Results */}
                <Heading>{`Results (${results.length})`}</Heading>
                {results.map((r, i) => {
                    const predicted = predictedFor(r);
                    const sev = predicted ? worstSeverity(predicted.issues) : null;
                    const statusColor = sev === 'error' ? errorColor : sev === 'warning' ? warnColor : undefined;
                    const playerMm = r.probe && r.player ? comparePlayer(r.probe, r.support, r.player) : [];
                    const factsMm = compareLiveVsFacts(r.support);
                    const manualMm = predicted ? compareManual(predicted, r.manual) : null;
                    const ref = referenceFor(reference, r.filename);
                    const tracks = r.probe?.tracks ?? [];
                    const count = (k: string) => tracks.filter(t => t.kind === k).length;
                    return (
                        <TouchableOpacity
                            key={r.uri}
                            style={[styles.card, { backgroundColor: theme.backgroundElement }, vtIndex === i && { borderColor: theme.textSecondary, borderWidth: 1 }]}
                            onPress={() => setManualFor(i)}
                            accessibilityRole="button"
                            accessibilityLabel={`${r.filename}, set what you observed`}
                        >
                            <ThemedText type="defaultSemiBold" numberOfLines={2}>{r.filename}</ThemedText>
                            <ThemedText style={styles.small}>
                                {`${r.folderLabel} · ${r.probe?.container ?? (r.probe ? 'unknown container' : 'not probed')} · ${fmtDuration(r.probe?.durationSeconds)} · ${count('video')}V ${count('audio')}A ${count('subtitle')}S`}
                            </ThemedText>
                            {predicted ? (
                                <ThemedText style={[styles.small, statusColor ? { color: statusColor } : null]}>
                                    {`${sev === 'error' ? 'Error' : sev === 'warning' ? 'Warning' : 'OK'} · video ${predicted.video} · audio ${predicted.audio} · subs ${predicted.subtitles}${predicted.hdr ? ' · HDR' : ''}${predicted.issues.length ? `\n${predicted.issues.join(', ')}` : ''}`}
                                </ThemedText>
                            ) : null}
                            <ThemedText style={styles.small}>
                                {[
                                    r.probe ? `probe ${Math.round(r.probe.wallMs)} ms` : null,
                                    r.support ? `support ${Math.round(r.support.wallMs)} ms` : null,
                                    r.decodeTest?.audio ? `dec A ${r.decodeTest.audio.ok ? (r.decodeTest.audio.allZero ? 'silent' : `${fmtNum(r.decodeTest.audio.realtimeFactor)}×`) : r.decodeTest.audio.reclaimed ? 'reclaimed' : 'FAIL'}` : null,
                                    r.decodeTest?.video ? `dec V ${r.decodeTest.video.ok ? `${fmtNum(r.decodeTest.video.realtimeFactor)}×` : r.decodeTest.video.inconclusive ? 'inconclusive' : r.decodeTest.video.reclaimed ? 'reclaimed' : 'FAIL'}` : null,
                                ].filter(Boolean).join(' · ')}
                            </ThemedText>
                            {[r.decodeTest?.audio, r.decodeTest?.video].some(d => d && !d.ok && d.errorMessage) ? (
                                <ThemedText style={styles.small}>
                                    {[
                                        r.decodeTest?.audio && !r.decodeTest.audio.ok ? `audio decode: ${r.decodeTest.audio.errorMessage ?? 'failed'}` : null,
                                        r.decodeTest?.video && !r.decodeTest.video.ok ? `video decode: ${r.decodeTest.video.errorMessage ?? 'failed'}` : null,
                                    ].filter(Boolean).join('\n')}
                                </ThemedText>
                            ) : null}
                            {METER_SLOTS.map(slot => {
                                const m = r.loudness[slot];
                                if (!m) return null;
                                const refVal = slot.endsWith('Sampled') ? ref?.sampledIntegratedLufs : ref?.integratedLufs;
                                const delta = m.ok && m.integratedLufs !== null && typeof refVal === 'number' ? m.integratedLufs - refVal : null;
                                return (
                                    <ThemedText key={slot} style={styles.small}>
                                        {m.ok
                                            ? `${slot}: ${fmtNum(m.integratedLufs, 2)} LUFS · ${fmtNum(m.realtimeFactor)}× · ${fmtNum(m.wallMs / 1000)} s${m.meterMs !== undefined ? ` (meter ${fmtNum(m.meterMs / 1000)} s)` : ''}${m.mode === 'full' && slot.endsWith('Sampled') ? ' (full: too short to sample)' : ''}${delta !== null ? ` · Δref ${delta >= 0 ? '+' : ''}${delta.toFixed(2)}` : ''}`
                                            : `${slot}: FAILED ${m.errorMessage ?? ''}`}
                                    </ThemedText>
                                );
                            })}
                            {ref ? <ThemedText style={styles.small}>{`reference: full ${fmtNum(ref.integratedLufs, 2)} · sampled ${fmtNum(ref.sampledIntegratedLufs, 2)} LUFS`}</ThemedText> : null}
                            {r.player ? (
                                <ThemedText style={styles.small}>
                                    {`player: ${r.player.loaded ? `loaded, ${r.player.videoTracks.length}V ${r.player.audioTrackCount}A ${r.player.subtitleTrackCount}S${r.player.playbackError ? ` · playback FAILED ${r.player.playbackError}` : r.player.played === false ? ' · did not start playing' : r.player.played ? ' · played' : ''}` : `FAILED ${r.player.error ?? ''}`}`}
                                </ThemedText>
                            ) : null}
                            {playerMm.map((m, k) => <ThemedText key={`p${k}`} style={[styles.small, { color: errorColor }]}>{`≠ player: ${m}`}</ThemedText>)}
                            {factsMm.map((m, k) => <ThemedText key={`f${k}`} style={[styles.small, { color: warnColor }]}>{`≠ facts: ${m}`}</ThemedText>)}
                            {manualMm ? <ThemedText style={[styles.small, { color: errorColor }]}>{`≠ observed: ${manualMm}`}</ThemedText> : null}
                            {r.errors.map((m, k) => <ThemedText key={`e${k}`} style={[styles.small, { color: errorColor }]}>{m}</ThemedText>)}
                            <ThemedText style={styles.small}>{`Observed: ${MANUAL_OBSERVATION_LABELS[r.manual]} (tap to change)`}</ThemedText>
                            <Btn title="Use in volume test" onPress={() => setVtIndex(i)} disabled={running || vtActive} />
                        </TouchableOpacity>
                    );
                })}

                {/* Volume test */}
                <Heading>Volume test</Heading>
                <Card>
                    <ThemedText style={styles.small}>
                        {vtIndex !== null && results[vtIndex] ? `File: ${results[vtIndex].filename}` : 'Pick a file with "Use in volume test" above.'}
                    </ThemedText>
                    <View style={styles.row}>
                        {(['1', '0.5', 'floor', 'auto'] as const).map(c => {
                            const target = vtIndex !== null ? results[vtIndex] : undefined;
                            const measured = target ? measuredFor(target) : null;
                            const kind = target ? kindOfName(target.filename) : null;
                            const aim = kind ? presetTarget(c, results, kind) : null;
                            const name = c === 'floor' ? 'Floor' : c === 'auto' ? 'Auto' : c;
                            const label = c === 'floor' || c === 'auto'
                                ? `${name}${measured !== null && aim !== null ? ` (${fmtNum(floorVolume(measured, aim), 3)})` : ' (needs ebur128)'}`
                                : name;
                            return (
                                <TouchableOpacity
                                    key={c}
                                    style={[styles.chip, vtChoice === c && { backgroundColor: theme.backgroundSelected }]}
                                    onPress={() => setVtChoice(c)}
                                    disabled={vtActive}
                                    accessibilityRole="radio"
                                    accessibilityState={{ selected: vtChoice === c }}
                                >
                                    <ThemedText style={styles.small}>{label}</ThemedText>
                                </TouchableOpacity>
                            );
                        })}
                    </View>
                    {(() => {
                        // Gain can only turn down: say so when the floor would need a boost.
                        const target = vtIndex !== null ? results[vtIndex] : undefined;
                        const measured = target ? measuredFor(target) : null;
                        const kind = target ? kindOfName(target.filename) : null;
                        if ((vtChoice !== 'floor' && vtChoice !== 'auto') || measured === null || !kind) return null;
                        const aim = presetTarget(vtChoice, results, kind);
                        if (aim === null) return null;
                        let what = `the ${aim} LUFS floor`;
                        if (vtChoice === 'auto') {
                            const t = autoTargetFor(results, kind);
                            const basis = t.basis === 'p10'
                                ? `P10 of ${t.count} measured ${kind} files`
                                : t.basis === 'floor'
                                    ? `the floor; P10 ${fmtNum(t.p10, 1)} is below it`
                                    : `the standard target; only ${t.count} measured, auto needs ${AUTO_TARGET_MIN_ITEMS}`;
                            what = `the auto target ${fmtNum(aim, 1)} LUFS (${basis})`;
                        }
                        const gainDb = aim - measured;
                        return (
                            <ThemedText style={styles.small}>
                                {gainDb > 0
                                    ? `Measured ${fmtNum(measured, 1)} LUFS is ${fmtNum(gainDb, 1)} dB below ${what}. Volume can't go above 1.0, so this file stays ${fmtNum(gainDb, 1)} dB quieter than files turned down to it.`
                                    : `Measured ${fmtNum(measured, 1)} LUFS → ${fmtNum(gainDb, 1)} dB to reach ${what}.`}
                            </ThemedText>
                        );
                    })()}
                    <View style={styles.row}>
                        <Btn title="Play" onPress={startVolumeTest} disabled={vtIndex === null || vtActive || running} />
                        <Btn title="Stop" onPress={stopVolumeTest} disabled={!vtActive} />
                    </View>
                    {vtActive && vtKindRef.current === 'video' ? (
                        <VideoView player={volumePlayer} style={styles.volumeVideo} nativeControls={false} contentFit="contain" />
                    ) : null}
                    {vtActive ? (
                        <ThemedText style={styles.mono}>
                            {`live: volume ${vtLive ? vtLive.volume.toFixed(4) : '…'} · ${vtLive ? (vtLive.playing ? 'playing' : 'paused') : ''}`}
                        </ThemedText>
                    ) : null}
                    {vtActive ? (
                        <View style={styles.row}>
                            <View style={styles.flex}>
                                <ThemedTextInput value={vtNote} onChangeText={setVtNote} placeholder="Note: phone call, notification duck, lock screen, HDMI receiver…" />
                            </View>
                            <Btn title="Add note" onPress={addNote} disabled={!vtNote.trim()} />
                        </View>
                    ) : null}
                    {vtLog ? (
                        <>
                            <ThemedText style={styles.small}>{`Requested ${vtLog.requestedVolume.toFixed(3)} · started ${vtLog.startedAt}`}</ThemedText>
                            {vtLog.samples.map((s, k) => (
                                <ThemedText key={k} style={styles.mono}>{`${s.t.toFixed(1)} s  vol ${s.volume.toFixed(4)}  ${s.playing ? 'playing' : 'paused'}${s.note ? `  # ${s.note}` : ''}`}</ThemedText>
                            ))}
                        </>
                    ) : null}
                    {volumeTests.length > 0 ? <ThemedText style={styles.small}>{`${volumeTests.length} volume test(s) saved in the report.`}</ThemedText> : null}
                </Card>

                {/* Summary */}
                <Heading>Summary</Heading>
                <Card>
                    <ThemedText style={styles.mono}>{summaryText(summary)}</ThemedText>
                    <Btn title="Export report (JSON + CSV)" onPress={exportReport} disabled={running || results.length === 0} />
                </Card>
            </ScrollView>

            <OptionSheet
                visible={manualFor !== null}
                title={manualFor !== null && results[manualFor] ? `What happened with ${results[manualFor].filename}?` : 'Observation'}
                options={(Object.keys(MANUAL_OBSERVATION_LABELS) as ManualObservation[]).map(k => ({
                    key: k,
                    label: MANUAL_OBSERVATION_LABELS[k],
                    selected: manualFor !== null && results[manualFor]?.manual === k,
                }))}
                onSelect={key => { if (manualFor !== null) setManual(manualFor, key as ManualObservation); }}
                onDismiss={() => setManualFor(null)}
            />
        </ThemedView>
    );
}

function summaryText(s: ReturnType<typeof summarizeReport>): string {
    const lines: string[] = [`${s.fileCount} files · ${s.errorCount} stage errors`];
    for (const [label, p] of Object.entries(s.probeMsByFolder)) {
        lines.push(`probe ${label}: n=${p.count} median ${fmtNum(p.median, 0)} · p90 ${fmtNum(p.p90, 0)} · max ${fmtNum(p.max, 0)} ms`);
    }
    const issues = Object.entries(s.issueCounts);
    if (issues.length) lines.push(`issues: ${issues.map(([k, v]) => `${k}=${v}`).join(', ')}`);
    lines.push(`player mismatches: ${s.playerMismatches.length} · manual mismatches: ${s.manualMismatches.length} · live≠facts: ${s.liveVsFactsMismatches.length}`);
    for (const slot of METER_SLOTS) {
        const m = s.meters[slot];
        if (m.runs > 0) lines.push(`${slot}: ${m.ok}/${m.runs} ok · rtf min ${fmtNum(m.realtimeMin)} median ${fmtNum(m.realtimeMedian)}`);
    }
    for (const mode of ['sampled', 'full'] as const) {
        const a = s.ebur128VsFfmpeg[mode];
        if (a.compared > 0) lines.push(`ebur128 vs ffmpeg ${mode}: max |Δ| ${fmtNum(a.maxAbsDelta, 2)} · ${a.withinTolerance}/${a.compared} within ${a.tolerance} LU`);
    }
    for (const [k, a] of Object.entries(s.vsReference)) {
        if (a.compared > 0) lines.push(`${k} vs reference: max |Δ| ${fmtNum(a.maxAbsDelta, 2)} · ${a.withinTolerance}/${a.compared} within ${a.tolerance} LU`);
    }
    return lines.join('\n');
}

const styles = StyleSheet.create({
    screen: { flex: 1 },
    content: { padding: 12, gap: 10 },
    flex: { flex: 1 },
    card: { borderRadius: 10, padding: 12, gap: 6 },
    heading: { fontSize: 13, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.6, marginTop: 10 },
    small: { fontSize: 13, lineHeight: 18, opacity: 0.85 },
    mono: { fontSize: 12, lineHeight: 16, fontFamily: 'monospace' },
    row: { flexDirection: 'row', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
    btn: { paddingVertical: 10, paddingHorizontal: 14, borderRadius: 8, alignSelf: 'flex-start' },
    btnText: { fontSize: 15, fontWeight: '500' },
    dangerText: { color: '#CC0000' },
    disabled: { opacity: 0.4 },
    toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: DIVIDER },
    chip: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, borderColor: DIVIDER },
    crossCheckView: { height: 54, width: 96, overflow: 'hidden', borderRadius: 4 },
    crossCheckVideo: { width: 96, height: 54 },
    volumeVideo: { width: '100%', aspectRatio: 16 / 9, backgroundColor: '#000' },
});
