/**
 * Canonical form of a decision used to compare votes: case-, markup- and
 * punctuation-insensitive ("**Option A.**" and "option a" are the same decision).
 */
export function normalizeDecision(decision: string): string {
  return decision
    .toLowerCase()
    .replace(/[*_`"'“”‘’[\]()]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[\s.!?,;:]+$/, '')
    .trim();
}

/** Whether the leading score reaches `threshold` of `total` without a tie for the lead */
export function hasWinner(scores: readonly number[], total: number, threshold: number): boolean {
  const [top, runnerUp] = [...scores].sort((a, b) => b - a);
  return top !== undefined && total > 0 && top !== runnerUp && top / total >= threshold;
}
