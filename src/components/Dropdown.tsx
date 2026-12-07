import { useCallback, useEffect, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TouchableOpacity, useWindowDimensions, View, type StyleProp, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import { Colors } from '@/constants/Colors';
import { useColorScheme } from '@/hooks/useColorScheme';
import { computeDropdownLayout, type DropdownAnchor, type DropdownLayout } from '@/utils/dropdownLayout';

// Row heights (padding + text/icon). Rows are given this as a minHeight so the menu height can be
// estimated before it is measured.
const ROW_HEIGHT = 46;
const COMPACT_ROW_HEIGHT = 36;

export interface DropdownOption<T> {
  id: T;
  label: string;
}

interface DropdownProps<T> {
  options: readonly DropdownOption<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  /** Smaller button and text, for dropdowns that sit inside a list row. */
  compact?: boolean;
  /** Overrides the button's size (e.g. a full-width button). */
  buttonStyle?: StyleProp<ViewStyle>;
  placeholder?: string;
  accessibilityLabel?: string;
}

/**
 * A pick-one dropdown. The button shows the option matching `value`, so it keeps up when the value
 * is reset or changed elsewhere. In the open menu every option has the same background and the
 * current one is marked with the tint colour and a tick, like OptionSheet, rather than a shaded row
 * that reads as a styling glitch.
 *
 * The menu is a Modal positioned from live window size and insets (see computeDropdownLayout), so
 * it stays on screen after rotation and scrolls when it doesn't fit.
 */
export function Dropdown<T extends string | number>({
  options,
  value,
  onChange,
  disabled,
  compact,
  buttonStyle,
  placeholder = 'Please select...',
  accessibilityLabel,
}: DropdownProps<T>) {
  const colorScheme = useColorScheme() === 'dark' ? 'dark' : 'light';
  const textColor = Colors[colorScheme].text;
  // The light tint is a blue; the dark one is plain white, which the bolder text and tick carry.
  const selectedColor = Colors[colorScheme].tint;
  const dropdownBg = colorScheme === 'dark' ? '#353636' : '#E9ECEF';
  const textStyle = compact ? styles.compactText : styles.text;
  const rowHeight = compact ? COMPACT_ROW_HEIGHT : ROW_HEIGHT;

  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const buttonRef = useRef<View>(null);
  const [anchor, setAnchor] = useState<DropdownAnchor | null>(null);
  const [measuredContentHeight, setMeasuredContentHeight] = useState<number | null>(null);
  const open = anchor !== null;

  const close = useCallback(() => setAnchor(null), []);

  // The anchor was measured for the old window size, so rotating closes the menu.
  useEffect(() => {
    setAnchor(null);
  }, [windowWidth, windowHeight]);

  const selectedIndex = options.findIndex(o => o.id === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;

  const openMenu = () => {
    if (disabled) return;
    buttonRef.current?.measureInWindow((x, y, width, height) => {
      setMeasuredContentHeight(null);
      setAnchor({ x, y, width, height });
    });
  };

  let layout: DropdownLayout | null = null;
  if (anchor) {
    layout = computeDropdownLayout({
      anchor,
      windowWidth,
      windowHeight,
      contentHeight: measuredContentHeight ?? options.length * rowHeight,
      insets,
    });
  }
  // Scroll so the selected row is the first one in view (clamped by the ScrollView when near the end).
  const initialOffset = Math.max(0, selectedIndex * rowHeight);

  return (
    <>
      <Pressable
        ref={buttonRef}
        onPress={openMenu}
        disabled={disabled}
        collapsable={false}
        style={[compact ? styles.compactButton : styles.button, { backgroundColor: dropdownBg }, buttonStyle, disabled && styles.disabled]}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ disabled: !!disabled, expanded: open }}
      >
        <Text style={[styles.buttonText, textStyle, { color: textColor }]} numberOfLines={1}>
          {selected?.label ?? placeholder}
        </Text>
        <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={16} color={textColor} />
      </Pressable>
      <Modal visible={open} transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={close}>
        <Pressable style={StyleSheet.absoluteFill} onPress={close} accessibilityRole="button" accessibilityLabel="Close" />
        {layout ? (
          <View
            style={[
              styles.menu,
              { backgroundColor: dropdownBg, top: layout.top, left: layout.left, width: layout.width, height: layout.height },
            ]}
          >
            <ScrollView
              contentOffset={{ x: 0, y: initialOffset }}
              onContentSizeChange={(_w, h) => setMeasuredContentHeight(h)}
            >
              {options.map(item => {
                const isSelected = item.id === value;
                return (
                  <TouchableOpacity
                    key={String(item.id)}
                    activeOpacity={0.7}
                    onPress={() => {
                      onChange(item.id);
                      close();
                    }}
                    style={[compact ? styles.compactItem : styles.item, { backgroundColor: dropdownBg }]}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: isSelected }}
                  >
                    <Text style={[styles.itemText, textStyle, { color: isSelected ? selectedColor : textColor }, isSelected && styles.selectedText]}>
                      {item.label}
                    </Text>
                    {isSelected ? <Ionicons name="checkmark" size={compact ? 16 : 20} color={selectedColor} /> : null}
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        ) : null}
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  button: {
    width: 150,
    height: 44,
    borderRadius: 10,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    gap: 6,
  },
  compactButton: {
    // The open menu is as wide as its button, so this keeps labels like "🎧 Audiobooks" on one line.
    minWidth: 124,
    height: 36,
    borderRadius: 8,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    gap: 4,
  },
  buttonText: {
    flexShrink: 1,
    flexGrow: 1,
  },
  text: {
    fontSize: 16,
    fontWeight: '500',
  },
  compactText: {
    fontSize: 13,
    fontWeight: '500',
  },
  menu: {
    position: 'absolute',
    borderRadius: 8,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.1,
    shadowRadius: 10,
    elevation: 10,
  },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 12,
    minHeight: ROW_HEIGHT,
    gap: 8,
  },
  compactItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 9,
    minHeight: COMPACT_ROW_HEIGHT,
    gap: 6,
  },
  itemText: {
    flex: 1,
  },
  selectedText: {
    fontWeight: '700',
  },
  disabled: {
    opacity: 0.4,
  },
});
