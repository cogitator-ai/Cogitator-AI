import { describe, expect, it } from 'vitest';
import { InMemoryAdapter, MemoryItems, MemoryRetriever, type MemoryFeedback } from '../index';

const scope = { agentId: 'support', userId: 'a', projectId: 'shop', threadId: 'refunds' };
const at = new Date('2026-11-01T00:00:00Z');

async function setup() {
  const adapter = new InMemoryAdapter();
  const items = new MemoryItems({ adapter });
  const [item] = await items.write([
    {
      scope: { agentId: scope.agentId },
      kind: 'lesson',
      content: 'Refund orders by mail',
      trust: 'system',
      confidence: 1,
      recordedAt: at,
      saidAt: at,
      sessionAt: at,
      evidence: [],
      verified: true,
    },
  ]);
  const event: MemoryFeedback = { scope, itemId: item.id, runId: 'first', outcome: 'helpful', at };
  const score = async (feedback?: readonly MemoryFeedback[], anchor = at) => {
    const { hits } = await new MemoryRetriever().retrieve({
      scope,
      items,
      history: [],
      input: 'How do I refund orders?',
      feedback,
      anchor,
    });
    expect(hits).toHaveLength(1);
    return hits[0].hit.score;
  };
  return { event, score };
}

describe('attributed feedback', () => {
  it('bounds the effect, decays it, counts one vote per run and ignores contradictory votes', async () => {
    const { event, score } = await setup();
    await expect(
      new MemoryRetriever().retrieve({
        feedback: [event],
        input: 'refund',
        history: [],
        anchor: at,
      })
    ).rejects.toThrow('reader scope');
    const base = await score();
    const extended = { ...event.scope, customerId: 'other' };
    expect(await score([{ ...event, scope: extended }])).toBe(base);
    const one = await score([event]);
    expect(one).toBeGreaterThan(base);
    expect(await score([event, event])).toBe(one);
    expect(await score([{ ...event, outcome: 'harmful' }])).toBeLessThan(base);
    expect(await score([event, { ...event, outcome: 'harmful' }, event])).toBe(base);
    expect(await score([event], new Date('2026-12-01'))).toBeLessThan(one);
    expect(
      await score(Array.from({ length: 100 }, (_, i) => ({ ...event, runId: String(i) })))
    ).toBeLessThan(1.35 * base);
  });

  it('isolates readers of a shared lesson and ignores evidence outside the time window', async () => {
    const { event, score } = await setup();
    const wrongScope = Object.keys(scope).map((key) => ({
      ...event,
      scope: { ...scope, [key]: 'other' },
    }));
    expect(
      await score([
        ...wrongScope,
        { ...event, scope: { agentId: scope.agentId } },
        { ...event, at: new Date(+at - 1) },
        { ...event, at: new Date(+at + 1) },
        { ...event, at: new Date(NaN) },
        { ...event, runId: ' ' },
        { ...event, itemId: 'gone' },
      ])
    ).toBe(await score());
  });
});
