import { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import { useSelector } from 'react-redux';
import { ThemedText } from '@/components/ThemedText';
import { ISSUE_COLORS } from '@/components/ui/IssueBadge';
import { issuesForFiles, selectIssuesEnabled } from '@/store/playbackIssueSelectors';
import type { EditItemType } from '@/hooks/useEditTarget';
import { ISSUE_SEVERITY, issueMessage } from '@/scripts/playbackIssues';
import type { IssueCode } from '@/scripts/playbackIssues';
import { getAudiobookWatchKeys, getShowWatchKeys } from '@/store/libraryReducer';
import { HIGH_SPREAD_LU } from '@/scripts/loudnessPlan';
import { selectLibraryAnalysis } from '@/store/settingsReducer';
import type { RootState } from '@/store/store';

/** The files an edit target stands for (its override key minus the namespace, or the files below it). */
function fileKeysFor(state: RootState, itemType: EditItemType, itemKey: string): string[] {
    const lib = state.libraryReducer;
    const rest = itemKey.slice(itemKey.indexOf(':') + 1);
    switch (itemType) {
        case 'movie':
        case 'personal':
        case 'episode':
            return [rest];
        case 'show':
            return lib.mediaLibrary[rest] ? getShowWatchKeys(lib.mediaLibrary[rest], lib.mediaOverrides) : [];
        case 'audiobook': {
            const book = lib.audiobooks.find((b) => b.folderKey === rest);
            return book ? getAudiobookWatchKeys(book) : [];
        }
    }
}

/**
 * The item's playback issues as plain-language lines (plan §5.3, "item details / edit mode"), for
 * the edit screen. Nothing while the compatibility check is off.
 */
export function PlaybackIssuesSection({ itemType, itemKey }: { itemType: EditItemType; itemKey: string }) {
    const enabled = useSelector(selectIssuesEnabled);
    const lib = useSelector((s: RootState) => s.libraryReducer);
    const settings = useSelector((s: RootState) => s.settingsReducer);
    const lines = useMemo(() => {
        if (!enabled) return null;
        const state = { libraryReducer: lib, settingsReducer: settings } as RootState;
        const keys = fileKeysFor(state, itemType, itemKey);
        // One line per issue, worded from the first file that has it.
        const out = new Map<IssueCode, string>();
        let checked = keys.length > 0;
        for (const key of keys) {
            const issues = issuesForFiles(state, [key]);
            checked &&= issues.checked;
            for (const code of issues.issues) {
                if (!out.has(code)) out.set(code, issueMessage(code, lib.probes[key], lib.playbackChecks[key]));
            }
        }
        return { entries: [...out.entries()], checked, files: keys.length };
    }, [enabled, lib, settings, itemType, itemKey]);

    if (!lines || lines.files === 0) return null;
    return (
        <View style={styles.section}>
            <ThemedText type="defaultSemiBold">Playback on this device</ThemedText>
            {lines.entries.length === 0 ? (
                <ThemedText style={styles.hint}>{lines.checked ? 'No problems found.' : 'Not checked yet.'}</ThemedText>
            ) : (
                lines.entries.map(([code, text]) => {
                    const severity = ISSUE_SEVERITY[code];
                    return (
                        <ThemedText key={code} style={styles.line}>
                            <ThemedText style={{ color: severity === 'info' ? undefined : ISSUE_COLORS[severity], fontWeight: '700' }}>
                                {severity === 'error' ? '● ' : severity === 'warning' ? '▲ ' : '· '}
                            </ThemedText>
                            {text}
                        </ThemedText>
                    );
                })
            )}
            {lines.entries.length > 0 && !lines.checked && (
                <ThemedText style={styles.hint}>Some files are still being checked.</ThemedText>
            )}
        </View>
    );
}

/** "−23.4 LUFS" with a real minus sign. */
const formatLufs = (lufs: number) => `${lufs < 0 ? '−' : ''}${Math.abs(lufs).toFixed(1)} LUFS`;

/**
 * What loudness measurement found for the item (plan §6.3), for the edit screen while the
 * normalisation part is on: the value and how it was measured, and a note when the sampled windows
 * disagreed a lot (the sampled value may be off). A show lists how many episodes are measured.
 */
export function LoudnessSection({ itemType, itemKey }: { itemType: EditItemType; itemKey: string }) {
    const enabled = useSelector((s: RootState) => selectLibraryAnalysis(s).normalisation);
    const lib = useSelector((s: RootState) => s.libraryReducer);
    const text = useMemo(() => {
        if (!enabled) return null;
        const loudness = lib.loudness;
        if (itemType === 'show') {
            const keys = fileKeysFor({ libraryReducer: lib } as RootState, itemType, itemKey).map((k) => `episode:${k}`);
            if (keys.length === 0) return null;
            const done = keys.filter((k) => loudness?.[k]).length;
            return [`${done} of ${keys.length} episodes measured.`];
        }
        const entry = loudness?.[itemKey];
        if (!entry) return ['Not measured yet.'];
        const how = entry.mode === 'group-inherited'
            ? 'same as the rest of the season'
            : `${entry.mode}${entry.files && entry.files.length > 1 ? `, ${entry.files.length} parts` : ''}`;
        const lines = [`${formatLufs(entry.lufs)} (${how}).`];
        if (entry.spreadLu > HIGH_SPREAD_LU) lines.push('The loudness varies a lot through this file, so this value may be off.');
        return lines;
    }, [enabled, lib, itemType, itemKey]);

    if (!text) return null;
    return (
        <View style={styles.section}>
            <ThemedText type="defaultSemiBold">Loudness</ThemedText>
            {text.map((line) => <ThemedText key={line} style={styles.line}>{line}</ThemedText>)}
        </View>
    );
}

const styles = StyleSheet.create({
    section: {
        gap: 6,
        paddingVertical: 12,
    },
    line: {
        fontSize: 14,
    },
    hint: {
        fontSize: 12,
        opacity: 0.7,
    },
});
