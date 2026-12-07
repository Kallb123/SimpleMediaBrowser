import { memo } from 'react';
import { StyleSheet, View } from 'react-native';
import { useSelector } from 'react-redux';
import { ThemedText } from '@/components/ThemedText';
import { selectFileDurations } from '@/store/libraryReducer';
import type { RootState } from '@/store/store';
import { formatMinutes } from '@/utils/formatMinutes';

export type DurationPillProps = {
  /** The file's `parsedPath` (movie, episode, Personal video, or audiobook part). */
  fileKey?: string;
};

/**
 * Small pill in a poster's bottom-right corner showing the file's length in minutes. Renders
 * nothing while the length is unknown.
 *
 * It subscribes to just its own entry, so other durations being recorded re-render only the
 * pills they belong to.
 */
export const DurationPill = memo(function DurationPill({ fileKey }: DurationPillProps) {
  const seconds = useSelector((state: RootState) =>
    fileKey !== undefined ? selectFileDurations(state)[fileKey] : undefined,
  );
  const label = seconds !== undefined ? formatMinutes(seconds) : null;
  if (!label) return null;

  return (
    <View style={styles.pill} pointerEvents="none" accessibilityLabel={`Length ${label}`}>
      <ThemedText style={styles.text}>{label}</ThemedText>
    </View>
  );
});

const styles = StyleSheet.create({
  // Bottom 8 keeps it clear of the 4px progress strip along the cell's bottom edge.
  pill: {
    position: 'absolute',
    bottom: 8,
    right: 4,
    backgroundColor: 'rgba(0,0,0,0.6)',
    borderRadius: 10,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  text: {
    fontSize: 11,
    fontWeight: '700',
    color: '#fff',
  },
});
