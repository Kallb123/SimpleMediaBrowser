/**
 * The building blocks of the Settings pages: preference rows, group headings and action rows.
 * Shared by `app/(drawer)/settings.tsx` and the sections it renders from other files
 * (`LibraryAnalysisSection`).
 */
import React from 'react';
import { StyleSheet, Switch, TouchableOpacity, View } from 'react-native';
import { ThemedText } from '@/components/ThemedText';
import { useTheme } from '@/hooks/use-theme';

export const DIVIDER_COLOR = 'rgba(128,128,128,0.35)';
export const DESTRUCTIVE_COLOR = '#E55';

/** One preference: a label (with an optional explanation under it) and its control on the right. */
export function SettingRow({ label, description, disabled, children }: {
  label: string;
  description?: string;
  disabled?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <View style={rowStyles.settingRow}>
      <View style={[rowStyles.settingText, disabled && rowStyles.disabled]}>
        <ThemedText style={rowStyles.settingLabel}>{label}</ThemedText>
        {description ? <ThemedText style={rowStyles.settingDescription}>{description}</ThemedText> : null}
      </View>
      {children}
    </View>
  );
}

export function SwitchRow({ label, description, value, onValueChange, disabled }: {
  label: string;
  description?: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <SettingRow label={label} description={description} disabled={disabled}>
      <Switch value={value} onValueChange={onValueChange} disabled={disabled} />
    </SettingRow>
  );
}

/** A small heading that splits a page into groups (like an Android preference category). */
export function GroupHeading({ children }: { children: string }) {
  const tint = useTheme().textSecondary;
  return <ThemedText style={[rowStyles.groupHeading, { color: tint }]} accessibilityRole="header">{children}</ThemedText>;
}

/** A tappable row for a one-off action (export, clear a cache...). */
export function ActionRow({ title, description, onPress, destructive, disabled }: {
  title: string;
  description: string;
  onPress: () => void;
  destructive?: boolean;
  disabled?: boolean;
}) {
  return (
    <TouchableOpacity
      style={[rowStyles.actionRow, disabled && rowStyles.disabled]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
    >
      <ThemedText style={[rowStyles.actionTitle, destructive && rowStyles.destructiveText]}>{title}</ThemedText>
      <ThemedText style={rowStyles.settingDescription}>{description}</ThemedText>
    </TouchableOpacity>
  );
}

export const rowStyles = StyleSheet.create({
  groupHeading: {
    fontSize: 13,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    marginTop: 12,
  },
  settingRow: {
    flexDirection: 'row',
    gap: 12,
    alignItems: 'center',
    minHeight: 48,
  },
  settingText: {
    flex: 1,
    gap: 2,
  },
  settingLabel: {
    fontSize: 16,
  },
  settingDescription: {
    fontSize: 13,
    lineHeight: 18,
    opacity: 0.6,
  },
  hintText: {
    opacity: 0.5,
    fontStyle: 'italic',
    fontSize: 13,
  },
  disabled: {
    opacity: 0.4,
  },
  actionRow: {
    gap: 2,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: DIVIDER_COLOR,
  },
  actionTitle: {
    fontSize: 15,
    fontWeight: '500',
  },
  destructiveText: {
    color: DESTRUCTIVE_COLOR,
  },
});
