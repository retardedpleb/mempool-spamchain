/** Share of serialized transaction bytes, using the same thresholds on all blocks. */
export function spamLevel(spamSize?: number | null, totalSize?: number | null): 'unknown' | 'low' | 'medium' | 'high' | 'extreme' {
  if (spamSize == null || totalSize == null || !Number.isFinite(spamSize) || !Number.isFinite(totalSize)
    || spamSize < 0 || totalSize < spamSize) {
    return 'unknown';
  }
  const percentage = totalSize ? 100 * spamSize / totalSize : 0;
  if (percentage >= 80) { return 'extreme'; }
  if (percentage >= 30) { return 'high'; }
  if (percentage >= 10) { return 'medium'; }
  return 'low';
}
