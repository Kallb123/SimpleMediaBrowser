import { useMemo, useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import Slider from '@react-native-community/slider';
import { useDispatch, useSelector } from 'react-redux';
import { ThemedText } from '@/components/ThemedText';
import { ISSUE_COLORS } from '@/components/ui/IssueBadge';
import { issuesForFiles, selectIssuesEnabled } from '@/store/playbackIssueSelectors';
import type { EditItemType } from '@/hooks/useEditTarget';
import { ISSUE_SEVERITY, issueMessage } from '@/scripts/playbackIssues';
import type { IssueCode } from '@/scripts/playbackIssues';
import { getAudiobookWatchKeys, getShowWatchKeys, setMediaOverride } from '@/store/libraryReducer';
import { HIGH_SPREAD_LU } from '@/scripts/loudnessPlan';
import { MAX_CUT_DB, formatLufs } from '@/scripts/LoudnessPlanner';
import type { LibraryGainPlan } from '@/scripts/LoudnessPlanner';
import { logger } from '@/scripts/Logger';
import { useTheme } from '@/hooks/use-theme';
import { useThemeColor } from '@/hooks/useThemeColor';
import { selectLoudnessPlan } from '@/store/loudnessSelectors';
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

const formatDb = (db: number) => `${Math.abs(db).toFixed(1)} dB`;

/** The planner's volume change for an item (plan §7.3), or null when there is nothing planned. */
function plannedGainLine(plan: LibraryGainPlan, itemKey: string): string | null {
    const gain = plan.items[itemKey];
    if (!gain) return null;
    const target = plan.targets[gain.category];
    switch (gain.status) {
        case 'unmeasured':
            return null;
        case 'overridden':
            return gain.gainDb < -0.05 ? `Volume set by hand: ${formatDb(gain.gainDb)} quieter.` : 'Volume set by hand: unchanged.';
        case 'adjusted':
            return gain.gainDb < -0.05
                ? `Planned volume: ${formatDb(gain.gainDb)} quieter, to the target of ${formatLufs(target.lufs)}.`
                : `Already at the target of ${formatLufs(target.lufs)}.`;
        case 'below-target':
            return `Quieter than the target of ${formatLufs(target.lufs)} by ${formatDb(gain.shortfallDb ?? 0)}, so it plays as it is.`;
    }
}

/**
 * What loudness measurement found for the item (plan §6.3), for the edit screen while the
 * normalisation part is on: the value and how it was measured, and a note when the sampled windows
 * disagreed a lot (the sampled value may be off), then the planned volume change (M6). A show lists
 * how many episodes are measured.
 */
export function LoudnessSection({ itemType, itemKey }: { itemType: EditItemType; itemKey: string }) {
    const enabled = useSelector((s: RootState) => selectLibraryAnalysis(s).normalisation);
    const lib = useSelector((s: RootState) => s.libraryReducer);
    const plan = useSelector(selectLoudnessPlan);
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
        const planned = plannedGainLine(plan, itemKey);
        if (!entry) return planned ? ['Not measured yet.', planned] : ['Not measured yet.'];
        const how = entry.mode === 'group-inherited'
            ? 'same as the rest of the season'
            : `${entry.mode}${entry.files && entry.files.length > 1 ? `, ${entry.files.length} parts` : ''}`;
        const lines = [`${formatLufs(entry.lufs)} (${how}).`];
        if (entry.spreadLu > HIGH_SPREAD_LU) lines.push('The loudness varies a lot through this file, so this value may be off.');
        if (planned) lines.push(planned);
        return lines;
    }, [enabled, lib, plan, itemType, itemKey]);

    if (!text) return null;
    return (
        <View style={styles.section}>
            <ThemedText type="defaultSemiBold">Loudness</ThemedText>
            {text.map((line) => <ThemedText key={line} style={styles.line}>{line}</ThemedText>)}
            {itemType !== 'show' && <VolumeOverride itemKey={itemKey} plan={plan} />}
        </View>
    );
}

/** The slider's steps (dB). */
const VOLUME_STEP_DB = 0.5;

/**
 * The per-item volume (plan §8.3): a slider from "as it is" down to the planner's largest cut,
 * stored as `gainDbOverride` on the item's override when released, and a button back to the
 * planned volume. It takes effect at once (the next time the item plays), not on Save.
 */
function VolumeOverride({ itemKey, plan }: { itemKey: string; plan: LibraryGainPlan }) {
    const dispatch = useDispatch();
    const theme = useTheme();
    const tint = useThemeColor({}, 'tint');
    const stored = useSelector((s: RootState) => s.libraryReducer.mediaOverrides[itemKey]?.gainDbOverride);
    const planned = plan.items[itemKey];
    const current = stored ?? planned?.gainDb ?? 0;
    // While the thumb is held, show its value; the override is stored on release.
    const [dragDb, setDragDb] = useState<number | null>(null);
    const shown = dragDb ?? current;

    const save = (db: number) => {
        const value = Math.min(0, Math.max(-MAX_CUT_DB, Math.round(db / VOLUME_STEP_DB) * VOLUME_STEP_DB));
        logger.log('EditItem', `Volume for ${itemKey} set by hand to ${value} dB`);
        dispatch(setMediaOverride({ key: itemKey, override: { gainDbOverride: value } }));
        setDragDb(null);
    };
    const reset = () => {
        logger.log('EditItem', `Volume for ${itemKey} back to the planned one`);
        dispatch(setMediaOverride({ key: itemKey, override: { gainDbOverride: undefined } }));
    };

    return (
        <View style={styles.volume}>
            <ThemedText style={styles.line}>
                {`Volume for this item: ${shown < -0.05 ? `${formatDb(shown)} quieter` : 'as it is'}${stored === undefined && dragDb === null ? ' (planned)' : ''}`}
            </ThemedText>
            <Slider
                style={styles.slider}
                minimumValue={-MAX_CUT_DB}
                maximumValue={0}
                step={VOLUME_STEP_DB}
                value={current}
                minimumTrackTintColor={tint}
                maximumTrackTintColor={theme.backgroundSelected}
                thumbTintColor={tint}
                onValueChange={setDragDb}
                onSlidingComplete={save}
                accessibilityLabel="Volume for this item"
            />
            {stored !== undefined && (
                <TouchableOpacity onPress={reset} accessibilityRole="button" style={styles.reset}>
                    <ThemedText style={[styles.line, { color: tint }]}>Use the planned volume</ThemedText>
                </TouchableOpacity>
            )}
            <ThemedText style={styles.hint}>Turns this item down when it plays in the app. Changes apply straight away.</ThemedText>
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
    volume: {
        gap: 4,
        paddingTop: 8,
    },
    slider: {
        width: '100%',
        height: 40,
    },
    reset: {
        alignSelf: 'flex-start',
        paddingVertical: 4,
    },
});
