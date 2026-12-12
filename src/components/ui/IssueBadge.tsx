import { memo } from 'react';
import { StyleSheet, View } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useItemIssues } from '@/hooks/usePlaybackIssues';
import { badgeSeverity, ISSUE_TITLES } from '@/scripts/playbackIssues';

export const ISSUE_COLORS = { error: '#d64545', warning: '#e0a325' } as const;

export type IssueBadgeProps = {
  /** The file this badge is for (its `parsedPath`). Set this or `fileKeys`. */
  fileKey?: string;
  /** For a folder (show / season / multi-part audiobook): lazily lists the files below it (stable identity). */
  fileKeys?: () => readonly string[];
  /** `poster` floats over a grid cell's top-right corner; `list` sits inline in a row. */
  variant: 'poster' | 'list';
};

/**
 * Red (error) or amber (warning) mark for an item the in-app player will have trouble with
 * (plan §5.3), worst of its files for a folder. Nothing while the compatibility check is off, the
 * files aren't analysed yet, or the only findings are informational.
 */
export const IssueBadge = memo(function IssueBadge({ fileKey, fileKeys, variant }: IssueBadgeProps) {
  const issues = useItemIssues(fileKey, fileKeys);
  const severity = issues ? badgeSeverity(issues.issues) : null;
  if (!issues || !severity) return null;
  const label = `${severity === 'error' ? 'Playback problem' : 'Playback warning'}: ${ISSUE_TITLES[issues.issues[0]]}`;
  return (
    <View
      style={[styles.circle, variant === 'poster' && styles.posterPosition, { backgroundColor: ISSUE_COLORS[severity] }]}
      pointerEvents="none"
      accessibilityLabel={label}
    >
      <Ionicons name={severity === 'error' ? 'alert' : 'warning-outline'} size={14} color="#fff" />
    </View>
  );
});

const styles = StyleSheet.create({
  circle: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.7)',
  },
  // Top-right: the edit pencil takes that corner in edit mode, so PosterBox hides the badge then.
  posterPosition: {
    position: 'absolute',
    top: 4,
    right: 4,
  },
});
