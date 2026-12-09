import { StyleSheet, TouchableOpacity, View, useWindowDimensions } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { ThemedText } from '@/components/ThemedText';
import { useTheme } from '@/hooks/use-theme';

/** The app's fixed accent (as on PosterBox / ResumePrompt): the theme tint is white in dark mode, which would hide white text. */
const ACCENT = '#0a7ea4';

type IconName = React.ComponentProps<typeof Ionicons>['name'];

interface PlaybackProblemPromptProps {
  /** The video's title (small, secondary). */
  title: string;
  heading: string;
  message: string;
  /** Small extra text, e.g. the unsupported mime type. */
  detail?: string;
  /** Large icon above the heading. */
  icon: IconName;
  /** Primary action: hand the video to another app. */
  onOpenExternally: () => void;
  /** Secondary outlined button (carry on regardless); omitted when there is nothing to carry on with. */
  dismissLabel?: string;
  dismissIcon?: IconName;
  onDismiss?: () => void;
  /** Low-emphasis "Close" (leaves the player). */
  onClose: () => void;
}

/**
 * Friendly "this video has a problem" card, drawn as an absolute-fill overlay inside the video player (not a
 * Modal, so an Android back press keeps closing the player). Same look as ResumePrompt: a card on a dimmed
 * backdrop with big rounded buttons, side by side in landscape. A backdrop tap does nothing.
 */
export function PlaybackProblemPrompt({
  title,
  heading,
  message,
  detail,
  icon,
  onOpenExternally,
  dismissLabel,
  dismissIcon,
  onDismiss,
  onClose,
}: PlaybackProblemPromptProps) {
  const theme = useTheme();
  const { width, height } = useWindowDimensions();
  const wide = width > height;
  const hasDismiss = !!dismissLabel && !!onDismiss;

  return (
    <View style={styles.overlay}>
      <View style={[styles.card, wide && styles.cardWide, { backgroundColor: theme.backgroundElement }]}>
        <View style={[styles.header, wide && styles.headerWide]}>
          <Ionicons name={icon} size={wide ? 44 : 64} color={ACCENT} accessible={false} />
          <View style={[styles.headerText, wide && styles.headerTextWide]}>
            <ThemedText style={[styles.centered, styles.small, { color: theme.textSecondary }]} numberOfLines={wide ? 1 : 2}>
              {title}
            </ThemedText>
            <ThemedText type="subtitle" style={styles.centered} accessibilityRole="header">
              {heading}
            </ThemedText>
          </View>
        </View>
        <ThemedText style={styles.centered}>{message}</ThemedText>
        {detail ? (
          <ThemedText style={[styles.centered, styles.small, { color: theme.textSecondary }]}>
            {detail}
          </ThemedText>
        ) : null}
        <View style={[styles.buttons, wide && styles.buttonsWide]}>
          <TouchableOpacity
            onPress={onOpenExternally}
            style={[styles.button, wide && styles.buttonWide, { backgroundColor: ACCENT }]}
            accessibilityRole="button"
            accessibilityLabel="Open in another app"
          >
            <Ionicons name="open-outline" size={32} color="#fff" />
            <ThemedText style={[styles.buttonLabel, styles.onTint]}>Open in another app</ThemedText>
          </TouchableOpacity>
          {hasDismiss && (
            <TouchableOpacity
              onPress={onDismiss}
              style={[styles.button, wide && styles.buttonWide, { borderWidth: 2, borderColor: ACCENT }]}
              accessibilityRole="button"
              accessibilityLabel={dismissLabel}
            >
              {dismissIcon && <Ionicons name={dismissIcon} size={30} color={ACCENT} />}
              <ThemedText style={[styles.buttonLabel, { color: ACCENT }]}>{dismissLabel}</ThemedText>
            </TouchableOpacity>
          )}
        </View>
        <TouchableOpacity
          onPress={onClose}
          style={styles.closeButton}
          accessibilityRole="button"
          accessibilityLabel="Close the video"
        >
          <ThemedText style={[styles.small, styles.closeLabel, { color: theme.textSecondary }]}>Close</ThemedText>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  card: {
    width: '85%',
    maxWidth: 420,
    padding: 20,
    borderRadius: 20,
    gap: 12,
  },
  cardWide: {
    maxWidth: 640,
    paddingVertical: 14,
    gap: 8,
  },
  header: {
    alignItems: 'center',
    gap: 8,
  },
  headerWide: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 14,
  },
  headerText: {
    gap: 4,
  },
  headerTextWide: {
    flexShrink: 1,
  },
  small: {
    fontSize: 14,
    lineHeight: 20,
  },
  centered: {
    textAlign: 'center',
  },
  buttons: {
    gap: 12,
    marginTop: 4,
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
    gap: 12,
    minHeight: 80,
    borderRadius: 16,
    paddingHorizontal: 16,
  },
  buttonLabel: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: 'bold',
    flexShrink: 1,
    textAlign: 'center',
  },
  onTint: {
    color: '#fff',
  },
  closeButton: {
    alignSelf: 'center',
    minHeight: 44,
    paddingHorizontal: 24,
    justifyContent: 'center',
  },
  closeLabel: {
    textDecorationLine: 'underline',
  },
});
