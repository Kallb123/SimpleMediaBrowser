/**
 * The "Library analysis" page of Settings (docs/library-analysis-plan.md §3.5): the two parts,
 * what has been done and what is left (with a time estimate), the setup sheet, and the
 * "Analyse library now" / "Re-check everything" / "Clear analysis data" actions.
 *
 * Unlike most of Settings these take effect at once, not on Save: they start or stop work.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Modal, PermissionsAndroid, Platform, Pressable, StyleSheet, Switch, TouchableOpacity, View } from 'react-native';
import Slider from '@react-native-community/slider';
import { useDispatch, useSelector } from 'react-redux';
import { ThemedText } from '@/components/ThemedText';
import { ActionRow, GroupHeading, SettingRow, SwitchRow, rowStyles } from '@/components/SettingsRows';
import { PlaybackIssuesList } from '@/components/PlaybackIssuesList';
import { Dropdown } from '@/components/Dropdown';
import { useTheme } from '@/hooks/use-theme';
import { useThemeColor } from '@/hooks/useThemeColor';
import { FLOOR_LUFS, describeGainPlan, formatLufs } from '@/scripts/LoudnessPlanner';
import type { LoudnessCategory, TargetSettings } from '@/scripts/LoudnessPlanner';
import { selectLoudnessPlan } from '@/store/loudnessSelectors';
import { LibraryAnalysisService } from '@/scripts/LibraryAnalysisService';
import { ANALYSIS_STAGE_LABELS, estimateMs, formatEstimate, listAnalysisFiles, planAnalysisWork, workCounts } from '@/scripts/libraryAnalysis';
import { estimateLoudnessMeasurements } from '@/scripts/loudnessPlan';
import { logger } from '@/scripts/Logger';
import { clearLibraryAnalysis, clearPlaybackChecks } from '@/store/libraryReducer';
import { selectAnalysisProgress } from '@/store/scanReducer';
import { selectFullVolumeButtonEnabled, selectLibraryAnalysis, selectLibraryAnalysisScreenOff, selectLibraryAnalysisTimings, selectNormalisationOptions, selectVideoAudioLanguage, setFullVolumeButtonEnabled, setLibraryAnalysis, setLibraryAnalysisScreenOff, setLoudnessTarget } from '@/store/settingsReducer';
import type { LibraryAnalysisSettings } from '@/store/settingsReducer';
import type { RootState } from '@/store/store';

const TAG = 'LibraryAnalysisSection';

const COMPAT_DESCRIPTION = "Finds files that won't play in the app on this device, before anyone presses play.";
const NORMALISE_DESCRIPTION = 'Measures how loud every video and audiobook is and plays them at the same volume in the app. Most get quieter, so you may want to raise your device volume once.';

/** One-line summary for the Settings category list. */
export function libraryAnalysisSummary(parts: LibraryAnalysisSettings, running: boolean, issueCounts?: string | null): string {
  if (!parts.compatibility && !parts.normalisation) return 'Off';
  const on = [parts.compatibility && 'Playback check', parts.normalisation && 'Audio levels'].filter(Boolean).join(' · ');
  return [on, running && 'running', parts.compatibility && issueCounts].filter(Boolean).join(' · ');
}

const SCREEN_OFF_DESCRIPTION = 'Analysis carries on when the screen locks, with its progress and a Stop button in a notification. When this is off, "Analyse library now" keeps the screen on instead.';

/**
 * Android 13+ hides the screen-off notification until the app may post notifications. The run
 * goes on either way, so a refusal only means no progress in the notification shade.
 */
async function askNotificationPermission(): Promise<void> {
  if (Platform.OS !== 'android' || Platform.Version < 33) return;
  try {
    const permission = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
    if (await PermissionsAndroid.check(permission)) return;
    const result = await PermissionsAndroid.request(permission);
    logger.log(TAG, `Notification permission: ${result}`);
  } catch (e) {
    logger.warn(TAG, 'Notification permission request failed', e);
  }
}

/** "About 4 min on its own." / "Under a minute on its own." */
const onItsOwn = (ms: number) => {
  const t = formatEstimate(ms);
  return `${t[0].toUpperCase()}${t.slice(1)} on its own.`;
};

export function LibraryAnalysisSection() {
  const dispatch = useDispatch();
  const theme = useTheme();
  const service = LibraryAnalysisService.getInstance();
  const parts = useSelector(selectLibraryAnalysis);
  const progress = useSelector(selectAnalysisProgress);
  const timings = useSelector(selectLibraryAnalysisTimings);
  const screenOff = useSelector(selectLibraryAnalysisScreenOff);
  const mediaLibrary = useSelector((s: RootState) => s.libraryReducer.mediaLibrary);
  const movies = useSelector((s: RootState) => s.libraryReducer.movies);
  const audiobooks = useSelector((s: RootState) => s.libraryReducer.audiobooks);
  const personal = useSelector((s: RootState) => s.libraryReducer.personal);
  const watchProgress = useSelector((s: RootState) => s.libraryReducer.watchProgress);
  const listenProgress = useSelector((s: RootState) => s.libraryReducer.listenProgress);
  const probes = useSelector((s: RootState) => s.libraryReducer.probes);
  const checks = useSelector((s: RootState) => s.libraryReducer.playbackChecks);
  const loudness = useSelector((s: RootState) => s.libraryReducer.loudness);
  const language = useSelector(selectVideoAudioLanguage);
  const [profile, setProfile] = useState<string | null>(service.knownDeviceProfile);
  const [setupOpen, setSetupOpen] = useState(false);
  const [draft, setDraft] = useState<LibraryAnalysisSettings>(parts);
  const enabled = parts.compatibility || parts.normalisation;

  useEffect(() => {
    service.deviceProfile().then(setProfile).catch((e) => logger.warn(TAG, 'deviceProfile failed', e));
    // A foreground run keeps the screen on only while this page is showing.
    return () => service.releaseScreen();
  }, [service]);

  const files = useMemo(
    () => listAnalysisFiles({ mediaLibrary, movies, audiobooks, personal, watchProgress, listenProgress }),
    [mediaLibrary, movies, audiobooks, personal, watchProgress, listenProgress],
  );
  const work = useMemo(() => planAnalysisWork(files, probes ?? {}, checks ?? {}, profile), [files, probes, checks, profile]);
  const loudnessLeft = useMemo(
    () => estimateLoudnessMeasurements(
      { mediaLibrary, movies, audiobooks, personal, watchProgress, listenProgress, probes: probes ?? {}, playbackChecks: checks ?? {}, loudness: loudness ?? {} },
      profile,
      language,
    ),
    [mediaLibrary, movies, audiobooks, personal, watchProgress, listenProgress, probes, checks, loudness, profile, language],
  );
  // Time per part: reading and checking files is shared; decode tests are compatibility's, measuring is normalisation's.
  const counts = workCounts(work);
  const sharedMs = estimateMs({ probe: counts.probe, check: counts.check }, timings, profile);
  const compatMs = estimateMs({ decode: counts.decode }, timings, profile);
  const normaliseMs = estimateMs({ loudness: loudnessLeft }, timings, profile);
  const partsMs = (p: LibraryAnalysisSettings) =>
    p.compatibility || p.normalisation ? sharedMs + (p.compatibility ? compatMs : 0) + (p.normalisation ? normaliseMs : 0) : 0;
  const leftMs = partsMs(parts);
  const checked = files.length - work.probe.length - work.check.length;

  const openSetup = (preset: Partial<LibraryAnalysisSettings> = {}) => {
    setDraft({ ...parts, ...preset });
    setSetupOpen(true);
  };

  /** "Analyse library now": everything left, held with the screen off or with the screen kept on. */
  const analyseNow = async () => {
    if (screenOff) await askNotificationPermission();
    void service.run({ foreground: true });
  };

  const start = (next: LibraryAnalysisSettings) => {
    dispatch(setLibraryAnalysis(next));
    setSetupOpen(false);
    void analyseNow();
  };

  // Another part is already on: switch this one on and let a background run pick up its work.
  const turnOn = (part: keyof LibraryAnalysisSettings) => {
    dispatch(setLibraryAnalysis({ [part]: true }));
    service.schedule(0);
  };

  const turnOff = (part: keyof LibraryAnalysisSettings) => {
    const others = part === 'compatibility' ? parts.normalisation : parts.compatibility;
    if (others) {
      dispatch(setLibraryAnalysis({ [part]: false }));
      return;
    }
    Alert.alert(
      'Stop library analysis?',
      'Nothing more will be analysed. What has been found so far is kept, and is used again if you turn this back on.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Stop',
          style: 'destructive',
          onPress: () => {
            dispatch(setLibraryAnalysis({ [part]: false }));
            service.stop();
          },
        },
      ],
    );
  };

  const confirmClear = () => {
    Alert.alert(
      'Clear analysis data?',
      'Forgets every file check on this device. If analysis is on, it starts again from the beginning.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Clear',
          style: 'destructive',
          onPress: () => {
            service.stop();
            dispatch(clearLibraryAnalysis());
          },
        },
      ],
    );
  };

  const status = progress.running && progress.stage
    ? `${ANALYSIS_STAGE_LABELS[progress.stage]}: ${progress.done} of ${progress.total}${progress.remainingMs !== null ? ` · ${formatEstimate(progress.remainingMs)} left` : ''}`
    : files.length === 0
      ? 'No files in the library yet.'
      : `${checked} of ${files.length} files checked${leftMs > 0 ? ` · ${formatEstimate(leftMs)} of work left` : ''}`;

  return (
    <>
      {!service.available && (
        <ThemedText style={rowStyles.hintText}>Library analysis needs the Android app; it isn&apos;t available in this build.</ThemedText>
      )}

      <GroupHeading>Parts</GroupHeading>
      <SwitchRow
        label="Check playback compatibility"
        description={COMPAT_DESCRIPTION}
        value={parts.compatibility}
        disabled={!service.available}
        onValueChange={(v) => (v ? (enabled ? turnOn('compatibility') : openSetup({ compatibility: true })) : turnOff('compatibility'))}
      />
      <SwitchRow
        label="Normalise audio levels"
        description={NORMALISE_DESCRIPTION}
        value={parts.normalisation}
        disabled={!service.available}
        onValueChange={(v) => (v ? (enabled ? turnOn('normalisation') : openSetup({ normalisation: true })) : turnOff('normalisation'))}
      />

      <GroupHeading>Status</GroupHeading>
      <SettingRow label={status}>
        {progress.running ? <Button title="Stop" onPress={() => service.stop()} /> : null}
      </SettingRow>
      {progress.running && progress.foreground && !screenOff && (
        <ThemedText style={rowStyles.hintText}>The screen stays on until this finishes. Locking it can interrupt the check.</ThemedText>
      )}
      {progress.running && screenOff && (
        <ThemedText style={rowStyles.hintText}>You can lock the screen: analysis keeps going, with its progress in a notification.</ThemedText>
      )}
      <SwitchRow
        label="Keep going with the screen off"
        description={SCREEN_OFF_DESCRIPTION}
        value={screenOff}
        disabled={!service.available}
        onValueChange={(v) => {
          logger.log(TAG, `Screen-off analysis ${v ? 'on' : 'off'}`);
          dispatch(setLibraryAnalysisScreenOff(v));
          if (v) void askNotificationPermission();
        }}
      />

      {parts.compatibility && <PlaybackIssuesList />}

      {parts.normalisation && <AudioLevels />}

      <GroupHeading>Actions</GroupHeading>
      <ActionRow
        title="Set up library analysis"
        description="Choose what to analyse, with how long it will take on this device."
        disabled={!service.available}
        onPress={() => openSetup()}
      />
      <ActionRow
        title="Analyse library now"
        description={`Works through everything left (test-playing and measuring loudness for the parts that are on)${screenOff ? ', even with the screen locked' : ', and keeps the screen on until done'}${leftMs > 0 ? ` (${formatEstimate(leftMs)})` : ''}. Otherwise analysis runs a little at a time after each scan.`}
        disabled={!enabled || progress.running || !service.available}
        onPress={() => void analyseNow()}
      />
      <ActionRow
        title="Re-check everything"
        description="Asks this device again about every file, without reading the files again."
        disabled={!enabled || !service.available}
        onPress={() => {
          service.stop();
          dispatch(clearPlaybackChecks());
          service.schedule(0);
        }}
      />
      <ActionRow destructive title="Clear analysis data" description="Forgets everything analysis has found." onPress={confirmClear} />

      <Modal visible={setupOpen} transparent animationType="fade" onRequestClose={() => setSetupOpen(false)} statusBarTranslucent>
        <View style={styles.overlay}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setSetupOpen(false)} accessibilityRole="button" accessibilityLabel="Close" />
          <View style={[styles.box, { backgroundColor: theme.backgroundElement }]}>
            <ThemedText type="subtitle" accessibilityRole="header">Set up library analysis</ThemedText>
            <ThemedText style={rowStyles.settingDescription}>
              Pick at least one. Analysis runs in the background after each scan; Start does the first pass now, with the screen kept on.
            </ThemedText>
            <SettingRow
              label="Check playback compatibility"
              description={files.length > 0 ? `${COMPAT_DESCRIPTION} ${onItsOwn(sharedMs + compatMs)}` : COMPAT_DESCRIPTION}
            >
              <Switch value={draft.compatibility} onValueChange={(v) => setDraft((d) => ({ ...d, compatibility: v }))} />
            </SettingRow>
            <SettingRow
              label="Normalise audio levels"
              description={files.length > 0 ? `${NORMALISE_DESCRIPTION} ${onItsOwn(sharedMs + normaliseMs)}` : NORMALISE_DESCRIPTION}
            >
              <Switch value={draft.normalisation} onValueChange={(v) => setDraft((d) => ({ ...d, normalisation: v }))} />
            </SettingRow>
            {files.length > 0 && (draft.compatibility || draft.normalisation) && (
              <ThemedText style={rowStyles.settingDescription}>
                {`Together: ${formatEstimate(partsMs(draft))} for ${files.length} files on this device.`}
              </ThemedText>
            )}
            <View style={styles.buttons}>
              <TouchableOpacity onPress={() => setSetupOpen(false)} style={styles.button} accessibilityRole="button">
                <ThemedText>Cancel</ThemedText>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => start(draft)}
                disabled={!draft.compatibility && !draft.normalisation}
                style={[styles.button, !draft.compatibility && !draft.normalisation && rowStyles.disabled]}
                accessibilityRole="button"
                accessibilityState={{ disabled: !draft.compatibility && !draft.normalisation }}
              >
                <ThemedText style={styles.startText}>Start</ThemedText>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

/** What the target dropdown offers; `standard` is split into its two references. */
type TargetChoice = 'auto' | 'ebu' | 'atsc' | 'custom';

const TARGET_CHOICES: readonly { id: TargetChoice; label: string }[] = [
  { id: 'auto', label: 'Automatic' },
  { id: 'ebu', label: 'Broadcast (−23 LUFS)' },
  { id: 'atsc', label: 'US broadcast (−24 LUFS)' },
  { id: 'custom', label: 'Custom' },
];

const choiceOf = (t: TargetSettings): TargetChoice =>
  t.mode === 'auto' ? 'auto' : t.mode === 'custom' ? 'custom' : t.standardLufs === -24 ? 'atsc' : 'ebu';

/** The custom target's range (LUFS). */
const CUSTOM_MIN_LUFS = -31;
const CUSTOM_MAX_LUFS = -14;

const TARGET_DESCRIPTIONS: Record<LoudnessCategory, string> = {
  video: 'Films, TV and Personal videos share one level, so switching between them needs no volume change.',
  audiobook: 'Audiobooks have their own level.',
};

/**
 * The normalisation summary (plan §7.3) and how each target is chosen (§7.2). Automatic lines up
 * about nine in ten items at the level of the quietest tenth; the louder references leave more
 * items quieter than the target, which play as they are.
 */
function AudioLevels() {
  const dispatch = useDispatch();
  const theme = useTheme();
  const tint = useThemeColor({}, 'tint');
  const options = useSelector(selectNormalisationOptions);
  const fullVolumeButton = useSelector(selectFullVolumeButtonEnabled);
  const plan = useSelector(selectLoudnessPlan);
  const summary = describeGainPlan(plan, options);
  const [dragLufs, setDragLufs] = useState<{ category: LoudnessCategory; lufs: number } | null>(null);

  const choose = (category: LoudnessCategory, choice: TargetChoice) => {
    const current = options[category];
    const settings: Partial<TargetSettings> =
      choice === 'auto' ? { mode: 'auto' }
        : choice === 'ebu' ? { mode: 'standard', standardLufs: -23 }
          : choice === 'atsc' ? { mode: 'standard', standardLufs: -24 }
            : { mode: 'custom', customLufs: current.customLufs ?? Math.min(CUSTOM_MAX_LUFS, Math.max(CUSTOM_MIN_LUFS, Math.round(plan.targets[category].lufs))) };
    logger.log(TAG, `Loudness target for ${category}: ${choice}`);
    dispatch(setLoudnessTarget({ category, settings }));
  };

  const row = (category: LoudnessCategory, label: string) => {
    const settings = options[category];
    const target = plan.targets[category];
    const custom = settings.mode === 'custom';
    const customLufs = dragLufs?.category === category ? dragLufs.lufs : settings.customLufs ?? target.lufs;
    const now = settings.mode === 'auto'
      ? ` Now ${formatLufs(target.lufs)}${target.source === 'standard' ? ' until enough items are measured' : ''}; never below ${formatLufs(FLOOR_LUFS[category])}.`
      : '';
    return (
      <View key={category}>
        <SettingRow label={label} description={`${TARGET_DESCRIPTIONS[category]}${now}`}>
          <Dropdown compact options={TARGET_CHOICES} value={choiceOf(settings)} onChange={(c) => choose(category, c)} accessibilityLabel={label} />
        </SettingRow>
        {custom && (
          <>
            <ThemedText style={rowStyles.hintText}>{`Custom level: ${formatLufs(customLufs)}`}</ThemedText>
            <Slider
              style={styles.slider}
              minimumValue={CUSTOM_MIN_LUFS}
              maximumValue={CUSTOM_MAX_LUFS}
              step={1}
              value={settings.customLufs ?? Math.round(target.lufs)}
              minimumTrackTintColor={tint}
              maximumTrackTintColor={theme.backgroundSelected}
              thumbTintColor={tint}
              onValueChange={(lufs) => setDragLufs({ category, lufs })}
              onSlidingComplete={(lufs) => {
                setDragLufs(null);
                logger.log(TAG, `Custom loudness target for ${category}: ${lufs} LUFS`);
                dispatch(setLoudnessTarget({ category, settings: { mode: 'custom', customLufs: lufs } }));
              }}
              accessibilityLabel={`${label}, custom level`}
            />
          </>
        )}
      </View>
    );
  };

  return (
    <>
      <GroupHeading>Audio levels</GroupHeading>
      {summary.map((line) => <ThemedText key={line} style={rowStyles.hintText}>{line}</ThemedText>)}
      {row('video', 'Video level')}
      {row('audiobook', 'Audiobook level')}
      <SwitchRow
        label="Full volume button"
        description="Adds a button to the video and audiobook players that plays what's on now at full volume, for a noisy room or a car. It only shows on items that were turned down."
        value={fullVolumeButton}
        onValueChange={(v) => {
          logger.log(TAG, `Full volume button ${v ? 'on' : 'off'}`);
          dispatch(setFullVolumeButtonEnabled(v));
        }}
      />
      <ThemedText style={rowStyles.hintText}>Each item&apos;s volume can also be set by hand from its edit screen.</ThemedText>
    </>
  );
}

const styles = StyleSheet.create({
  slider: {
    width: '100%',
    height: 40,
  },
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  box: {
    borderRadius: 12,
    padding: 20,
    width: '90%',
    maxWidth: 480,
    gap: 12,
  },
  buttons: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  button: {
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 8,
  },
  startText: {
    fontWeight: '700',
  },
});
