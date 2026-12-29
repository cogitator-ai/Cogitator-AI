import type { MemoryItem, MemoryItemScope } from '@cogitator-ai/types';
import { z } from 'zod';
import { sameScope } from '../memory-items';

const scopeSchema = z.strictObject({
  agentId: z.string().min(1),
  userId: z.string().optional(),
  threadId: z.string().optional(),
  projectId: z.string().optional(),
});

const eventSchema = z.strictObject({
  scope: scopeSchema,
  itemId: z.string().min(1),
  runId: z.string().trim().min(1),
  outcome: z.enum(['helpful', 'harmful']),
  at: z.date(),
});

/** Evidence the host attributed to one item used in a run, under the reader's full scope. */
export type MemoryFeedback = z.infer<typeof eventSchema>;

const HALF_LIFE_MS = 30 * 86_400_000;
const MAX_INFLUENCE = 0.35;

/** Independent runs vote once. Contradictory reports from the same run cancel each other. */
export function feedbackWeights(
  events: readonly MemoryFeedback[],
  scope: MemoryItemScope,
  items: ReadonlyMap<string, MemoryItem>,
  anchor: Date
): Map<string, number> {
  const votes = new Map<string, Map<string, number>>();
  for (const value of events) {
    if (!items.has(value?.itemId)) continue;
    const parsed = eventSchema.safeParse(value);
    if (!parsed.success) continue;
    const { itemId, runId, outcome, at, scope: reader } = parsed.data;
    const item = items.get(itemId);
    if (!item || !sameScope(scope, reader) || at < item.recordedAt || at > anchor) continue;
    const age = anchor.getTime() - at.getTime();
    if (!Number.isFinite(age)) continue;
    const vote = (outcome === 'helpful' ? 1 : -1) * 2 ** (-age / HALF_LIFE_MS);
    const runs = votes.get(itemId) ?? new Map<string, number>();
    const previous = runs.get(runId);
    if (previous === undefined) runs.set(runId, vote);
    else if (Math.sign(previous) !== Math.sign(vote)) runs.set(runId, 0);
    else if (Math.abs(vote) < Math.abs(previous)) runs.set(runId, vote);
    votes.set(itemId, runs);
  }
  const weights = new Map<string, number>();
  for (const [id, runs] of votes) {
    let total = 0;
    let mass = 0;
    for (const vote of runs.values()) {
      total += vote;
      mass += Math.abs(vote);
    }
    weights.set(id, 1 + (MAX_INFLUENCE * total) / (2 + mass));
  }
  return weights;
}
