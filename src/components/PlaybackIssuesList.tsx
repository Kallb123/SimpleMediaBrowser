/**
 * The Playback issues list on the Library analysis settings page (docs/library-analysis-plan.md
 * §5.3): every item with an error or warning, worst first, then by section. A row expands to the
 * plain-language lines and an "Open in another app" button. Below it, how many files use each
 * codec, from the stored probes.
 */
import React, { useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { useSelector } from 'react-redux';
import { ThemedText } from '@/components/ThemedText';
import { GroupHeading, rowStyles, DIVIDER_COLOR } from '@/components/SettingsRows';
import { ISSUE_COLORS } from '@/components/ui/IssueBadge';
import { selectLibraryIssueSummary } from '@/store/playbackIssueSelectors';
import type { IssueListEntry, IssueSection, LibraryIssueSummary } from '@/store/playbackIssueSelectors';
import { logger } from '@/scripts/Logger';
import { openMediaInExternalApp } from '@/scripts/openMedia';
import { ISSUE_TITLES, issueMessage } from '@/scripts/playbackIssues';
import type { RootState } from '@/store/store';

const TAG = 'PlaybackIssues';
/** Rows shown per severity before "Show all". */
const PAGE = 30;
const SECTION_LABELS: Record<IssueSection, string> = { tv: 'TV', movies: 'Movies', personal: 'Personal', audiobooks: 'Audiobooks' };

/** "3 won't play · 12 with warnings", or null when there is nothing to report. */
export function issueCountsLabel(counts: LibraryIssueSummary['counts']): string | null {
  const parts = [
    counts.error > 0 && `${counts.error} won't play`,
    counts.warning > 0 && `${counts.warning} with warnings`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function PlaybackIssuesList() {
  const summary = useSelector(selectLibraryIssueSummary);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showAll, setShowAll] = useState<Record<'error' | 'warning', boolean>>({ error: false, warning: false });

  const errors = summary.entries.filter((e) => e.severity === 'error');
  const warnings = summary.entries.filter((e) => e.severity === 'warning');
  const counts = issueCountsLabel(summary.counts);

  const group = (severity: 'error' | 'warning', entries: IssueListEntry[]) => {
    if (entries.length === 0) return null;
    const shown = showAll[severity] ? entries : entries.slice(0, PAGE);
    let lastSection: IssueSection | null = null;
    return (
      <View>
        <ThemedText style={[styles.severityHeading, { color: ISSUE_COLORS[severity] }]}>
          {severity === 'error' ? `Won't play here (${entries.length})` : `Warnings (${entries.length})`}
        </ThemedText>
        {shown.map((entry) => {
          const sectionHeading = entry.section !== lastSection ? SECTION_LABELS[entry.section] : null;
          lastSection = entry.section;
          return (
            <React.Fragment key={entry.key}>
              {sectionHeading && <ThemedText style={styles.sectionHeading}>{sectionHeading}</ThemedText>}
              <IssueRow entry={entry} open={expanded === entry.key} onToggle={() => setExpanded((k) => (k === entry.key ? null : entry.key))} />
            </React.Fragment>
          );
        })}
        {entries.length > shown.length && (
          <TouchableOpacity onPress={() => setShowAll((s) => ({ ...s, [severity]: true }))} style={styles.more} accessibilityRole="button">
            <ThemedText style={styles.link}>Show all {entries.length}</ThemedText>
          </TouchableOpacity>
        )}
      </View>
    );
  };

  return (
    <>
      <GroupHeading>Playback issues</GroupHeading>
      <ThemedText style={rowStyles.hintText}>
        {summary.total === 0
          ? 'No files in the library yet.'
          : `${counts ?? 'No problems found'}${summary.checked < summary.total ? ` so far (${summary.checked} of ${summary.total} files checked on this device)` : ''}.`}
      </ThemedText>
      {group('error', errors)}
      {group('warning', warnings)}
      {summary.codecs.length > 0 && (
        <>
          <GroupHeading>Codecs in your library</GroupHeading>
          <ThemedText style={rowStyles.hintText}>
            {(['video', 'audio'] as const).map((kind) => {
              const list = summary.codecs.filter((c) => c.kind === kind);
              if (list.length === 0) return null;
              return `${kind === 'video' ? 'Video' : 'Audio'}: ${list.map((c) => `${c.name} ${c.files}`).join(', ')}\n`;
            })}
          </ThemedText>
        </>
      )}
    </>
  );
}

function IssueRow({ entry, open, onToggle }: { entry: IssueListEntry; open: boolean; onToggle: () => void }) {
  const probe = useSelector((s: RootState) => (open ? s.libraryReducer.probes[entry.file.parsedPath] : undefined));
  const check = useSelector((s: RootState) => (open ? s.libraryReducer.playbackChecks[entry.file.parsedPath] : undefined));
  const visible = entry.issues.issues.filter((c) => c !== 'no-subtitles');

  const openExternally = () => {
    logger.log(TAG, `Opening ${entry.file.path} in another app from the issues list`);
    openMediaInExternalApp(entry.file.path, entry.file.filename).catch((e: unknown) => logger.error(TAG, `Failed to open ${entry.file.path}`, e));
  };

  return (
    <View style={styles.row}>
      <TouchableOpacity onPress={onToggle} accessibilityRole="button" accessibilityState={{ expanded: open }}>
        <ThemedText style={rowStyles.settingLabel} numberOfLines={open ? undefined : 1}>{entry.title}</ThemedText>
        <ThemedText style={rowStyles.settingDescription} numberOfLines={1}>{visible.map((c) => ISSUE_TITLES[c]).join(' · ')}</ThemedText>
      </TouchableOpacity>
      {open && (
        <View style={styles.details}>
          {visible.map((code) => (
            <ThemedText key={code} style={rowStyles.settingDescription}>• {issueMessage(code, probe, check)}</ThemedText>
          ))}
          <TouchableOpacity onPress={openExternally} style={styles.more} accessibilityRole="button">
            <ThemedText style={styles.link}>Open in another app</ThemedText>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  severityHeading: {
    fontWeight: '700',
    marginTop: 8,
    marginBottom: 2,
  },
  sectionHeading: {
    fontSize: 12,
    opacity: 0.7,
    marginTop: 6,
  },
  row: {
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: DIVIDER_COLOR,
  },
  details: {
    marginTop: 6,
    gap: 4,
  },
  more: {
    paddingVertical: 6,
  },
  link: {
    color: '#0a7ea4',
    fontWeight: '600',
  },
});
