/** Formats a length of time in seconds as whole minutes (`42 min`), rounded to the nearest minute but never below `1 min`. Unusable or non-positive input gives `null`. */
export function formatMinutes(totalSeconds: number): string | null {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return null;
  return `${Math.max(1, Math.round(totalSeconds / 60))} min`;
}
