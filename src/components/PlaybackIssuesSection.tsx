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
