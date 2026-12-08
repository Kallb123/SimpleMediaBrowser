import { Modal, Pressable, StyleSheet, TouchableOpacity, View, useWindowDimensions } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { ThemedText } from '@/components/ThemedText';
import { useTheme } from '@/hooks/use-theme';
import { formatClock } from '@/utils/formatClock';

/** The app's fixed accent (as on PosterBox / ProgressStrip): the theme tint is white in dark mode, which would hide white text. */
const ACCENT = '#0a7ea4';

interface ResumePromptProps {
  visible: boolean;
  /** The item's label. */
  title: string;
  /** Saved position, in seconds. */
  resumeAt: number;
  /** Length in seconds; 0 or undefined when unknown (the progress bar is then hidden). */
  duration?: number;
  onResume: () => void;
  onStartOver: () => void;
  /** Backdrop tap or Android back button. */
  onDismiss: () => void;
}

/**
 * The "resume or start over?" dialog for a part-watched video: a dimmed backdrop (tap to dismiss), the title, a
 * thin progress bar when the length is known, and two big, kid-friendly buttons (Resume first, then Start over).
 * In landscape the buttons sit side by side so the card fits a short screen.
 */
export function ResumePrompt({ visible, title, resumeAt, duration, onResume, onStartOver, onDismiss }: ResumePromptProps) {
  const theme = useTheme();
  const { width, height } = useWindowDimensions();
  const wide = width > height;
  const fraction = duration && duration > 0 ? Math.min(1, Math.max(0, resumeAt / duration)) : null;
  const resumeLabel = `from ${formatClock(resumeAt)}`;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onDismiss} statusBarTranslucent>
      <View style={styles.overlay}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel="Close"
        />
        <View style={[styles.card, wide && styles.cardWide, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText type="subtitle" style={styles.title} numberOfLines={wide ? 1 : 2} accessibilityRole="header">
            {title}
          </ThemedText>
          {fraction !== null ? (
            <View style={[styles.track, { backgroundColor: theme.backgroundSelected }]}>
              <View style={[styles.fill, { backgroundColor: ACCENT, width: `${fraction * 100}%` }]} />
            </View>
          ) : null}
          <View style={[styles.buttons, wide && styles.buttonsWide]}>
            <TouchableOpacity
              onPress={onResume}
              style={[styles.button, wide && styles.buttonWide, { backgroundColor: ACCENT }]}
              accessibilityRole="button"
              accessibilityLabel={`Resume ${resumeLabel}`}
            >
              <Ionicons name="play" size={36} color="#fff" />
              <View>
                <ThemedText style={[styles.buttonLabel, styles.onTint]}>Resume</ThemedText>
                <ThemedText style={[styles.buttonSub, styles.onTint]}>{resumeLabel}</ThemedText>
              </View>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={onStartOver}
              style={[styles.button, wide && styles.buttonWide, { borderWidth: 2, borderColor: ACCENT }]}
              accessibilityRole="button"
              accessibilityLabel="Start over from the beginning"
            >
              <Ionicons name="refresh" size={32} color={ACCENT} />
              <ThemedText style={[styles.buttonLabel, { color: ACCENT }]}>Start over</ThemedText>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  card: {
    width: '85%',
    maxWidth: 420,
    padding: 20,
    borderRadius: 20,
    gap: 16,
  },
  cardWide: {
    maxWidth: 600,
  },
  title: {
    textAlign: 'center',
  },
  track: {
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  fill: {
    height: '100%',
    borderRadius: 3,
  },
  buttons: {
    gap: 12,
  },
  buttonsWide: {
    flexDirection: 'row',
  },
  buttonWide: {
    flex: 1,
  },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 14,
    minHeight: 80,
    borderRadius: 16,
    paddingHorizontal: 16,
  },
  buttonLabel: {
    fontSize: 22,
    lineHeight: 28,
    fontWeight: 'bold',
  },
  buttonSub: {
    fontSize: 16,
    lineHeight: 20,
  },
  onTint: {
    color: '#fff',
  },
});
