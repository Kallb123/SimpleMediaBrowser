import { useMemo } from 'react';
import { useSelector } from 'react-redux';
import { fileIssues, rollupIssues, NOT_ANALYSED } from '@/scripts/playbackIssues';
import type { FileIssues } from '@/scripts/playbackIssues';
import { selectChecks, selectIssueContext, selectIssuesEnabled, selectProbes, selectSidecarCounts } from '@/store/playbackIssueSelectors';

/**
 * The rolled-up issues of the files a tile or row stands for, or null while the compatibility
 * check is off. Pass a single key, or a stable function listing a folder's keys (as `WatchedBadge`).
 */
export function useItemIssues(fileKey: string | undefined, fileKeys?: () => readonly string[]): FileIssues | null {
    const enabled = useSelector(selectIssuesEnabled);
    const probes = useSelector(selectProbes);
    const checks = useSelector(selectChecks);
    const ctx = useSelector(selectIssueContext);
    const sidecars = useSelector(selectSidecarCounts);
    const keys = useMemo(
        () => (fileKey !== undefined ? [fileKey] : enabled ? fileKeys?.() ?? [] : []),
        [fileKey, fileKeys, enabled],
    );
    return useMemo(() => {
        if (!enabled) return null;
        if (keys.length === 0) return NOT_ANALYSED;
        return rollupIssues(keys.map((k) => fileIssues(probes[k], checks[k], sidecars.get(k) ?? 0, ctx)));
    }, [enabled, keys, probes, checks, sidecars, ctx]);
}
