/**
 * The "Library analysis" page of Settings (docs/library-analysis-plan.md §3.5): the two parts,
 * what has been done and what is left (with a time estimate), the setup sheet, and the
 * "Analyse library now" / "Re-check everything" / "Clear analysis data" actions.
 *
 * Unlike most of Settings these take effect at once, not on Save: they start or stop work.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Modal, Pressable, StyleSheet, Switch, TouchableOpacity, View } from 'react-native';
import { useDispatch, useSelector } from 'react-redux';
import { ThemedText } from '@/components/ThemedText';
import { ActionRow, GroupHeading, SettingRow, SwitchRow, rowStyles } from '@/components/SettingsRows';
import { PlaybackIssuesList } from '@/components/PlaybackIssuesList';
import { useTheme } from '@/hooks/use-theme';
import { LibraryAnalysisService } from '@/scripts/LibraryAnalysisService';
import { estimateMs, formatEstimate, listAnalysisFiles, planAnalysisWork, workCounts } from '@/scripts/libraryAnalysis';
import type { AnalysisStage } from '@/scripts/libraryAnalysis';
import { logger } from '@/scripts/Logger';
import { clearLibraryAnalysis, clearPlaybackChecks } from '@/store/libraryReducer';
import { selectAnalysisProgress } from '@/store/scanReducer';
import { selectLibraryAnalysis, selectLibraryAnalysisTimings, setLibraryAnalysis } from '@/store/settingsReducer';
import type { LibraryAnalysisSettings } from '@/store/settingsReducer';
import type { RootState } from '@/store/store';

const TAG = 'LibraryAnalysisSection';

export const STAGE_LABELS: Record<AnalysisStage, string> = {
  probe: 'Reading files',
  check: 'Checking playback',
  decode: 'Test-playing files',
};

const COMPAT_DESCRIPTION = "Finds files that won't play in the app on this device, before anyone presses play.";
const NORMALISE_DESCRIPTION = 'Plays everything at the same loudness. Coming in a later update.';

/** One-line summary for the Settings category list. */
export function libraryAnalysisSummary(parts: LibraryAnalysisSettings, running: boolean, issueCounts?: string | null): string {
  if (!parts.compatibility && !parts.normalisation) return 'Off';
  const on = [parts.compatibility && 'Playback check', parts.normalisation && 'Audio levels'].filter(Boolean).join(' · ');
  return [on, running && 'running', parts.compatibility && issueCounts].filter(Boolean).join(' · ');
}

export function LibraryAnalysisSection() {
  const dispatch = useDispatch();
  const theme = useTheme();
  const service = LibraryAnalysisService.getInstance();
  const parts = useSelector(selectLibraryAnalysis);
  const progress = useSelector(selectAnalysisProgress);
  const timings = useSelector(selectLibraryAnalysisTimings);
  const mediaLibrary = useSelector((s: RootState) => s.libraryReducer.mediaLibrary);
  const movies = useSelector((s: RootState) => s.libraryReducer.movies);
  const audiobooks = useSelector((s: RootState) => s.libraryReducer.audiobooks);
  const personal = useSelector((s: RootState) => s.libraryReducer.personal);
  const watchProgress = useSelector((s: RootState) => s.libraryReducer.watchProgress);
  const listenProgress = useSelector((s: RootState) => s.libraryReducer.listenProgress);
  const probes = useSelector((s: RootState) => s.libraryReducer.probes);
  const checks = useSelector((s: RootState) => s.libraryReducer.playbackChecks);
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
  const leftMs = estimateMs(workCounts(work), timings, profile);
  const checked = files.length - work.probe.length - work.check.length;

  const openSetup = (preset: Partial<LibraryAnalysisSettings> = {}) => {
    setDraft({ ...parts, ...preset });
    setSetupOpen(true);
  };

  const start = (next: LibraryAnalysisSettings) => {
    dispatch(setLibraryAnalysis(next));
    setSetupOpen(false);
    void service.run({ foreground: true });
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
    ? `${STAGE_LABELS[progress.stage]}: ${progress.done} of ${progress.total}${progress.remainingMs !== null ? ` · ${formatEstimate(progress.remainingMs)} left` : ''}`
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
        onValueChange={(v) => (v ? (enabled ? dispatch(setLibraryAnalysis({ compatibility: true })) : openSetup({ compatibility: true })) : turnOff('compatibility'))}
      />
      <SwitchRow label="Normalise audio levels" description={NORMALISE_DESCRIPTION} value={parts.normalisation} disabled onValueChange={() => {}} />

      <GroupHeading>Status</GroupHeading>
      <SettingRow label={status}>
        {progress.running ? <Button title="Stop" onPress={() => service.stop()} /> : null}
      </SettingRow>
      {progress.running && progress.foreground && (
        <ThemedText style={rowStyles.hintText}>The screen stays on until this finishes. Locking it can interrupt the check.</ThemedText>
      )}

      {parts.compatibility && <PlaybackIssuesList />}

      <GroupHeading>Actions</GroupHeading>
      <ActionRow
        title="Set up library analysis"
        description="Choose what to analyse, with how long it will take on this device."
        disabled={!service.available}
        onPress={() => openSetup()}
      />
      <ActionRow
        title="Analyse library now"
        description={`Works through everything left, including test-playing each file, and keeps the screen on until done${leftMs > 0 ? ` (${formatEstimate(leftMs)})` : ''}. Otherwise analysis runs a little at a time after each scan.`}
        disabled={!enabled || progress.running || !service.available}
        onPress={() => void service.run({ foreground: true })}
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
              description={files.length > 0 ? `${COMPAT_DESCRIPTION} Takes ${formatEstimate(leftMs)} for ${files.length} files on this device.` : COMPAT_DESCRIPTION}
            >
              <Switch value={draft.compatibility} onValueChange={(v) => setDraft((d) => ({ ...d, compatibility: v }))} />
            </SettingRow>
            <SettingRow label="Normalise audio levels" description={NORMALISE_DESCRIPTION} disabled>
              <Switch value={false} disabled />
            </SettingRow>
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

const styles = StyleSheet.create({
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
