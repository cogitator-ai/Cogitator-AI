import { it, expect } from 'vitest';
import { ContextBuilder, InMemoryAdapter, MemoryItems } from '@cogitator-ai/memory';

it('uses verified feedback for hybrid recall without changing the next reader or the store', async () => {
  const memoryAdapter = new InMemoryAdapter();
  await memoryAdapter.connect();
  try {
    const scope = { agentId: 'shop', threadId: 'help', userId: 'ana' };
    await memoryAdapter.createThread(scope.agentId, {}, scope.threadId);
    const memoryItems = new MemoryItems({ adapter: memoryAdapter });
    const at = new Date('2026-12-10');
    const items = await memoryItems.write(
      ['mail', 'desk'].map((method) => ({
        kind: 'lesson' as const,
        content: 'Refund orders by ' + method,
        scope,
        evidence: [],
        trust: 'system' as const,
        confidence: 1,
        verified: true,
        recordedAt: at,
        saidAt: at,
        sessionAt: at,
      }))
    );
    const builder = new ContextBuilder(
      { strategy: 'hybrid', maxTokens: 4000, includeFacts: false },
      { memoryAdapter, memoryItems }
    );
    const request = { ...scope, currentInput: 'How do I refund orders?', asOf: at };
    const before = await memoryItems.query({ scope });
    const first = (await builder.build(request)).recalled?.items[0];
    if (!first) throw new Error('Expected a recalled lesson');
    const other = items.find((item) => item.id !== first?.id);
    const unrelated = await builder.build({
      ...request,
      feedback: [
        {
          scope: { ...scope, userId: 'bob' },
          at,
          itemId: first.id,
          outcome: 'harmful',
          runId: 'another',
        },
      ],
    });
    expect(unrelated.recalled?.items[0]?.id).toBe(first.id);
    const after = await builder.build({
      ...request,
      feedback: [{ scope, at, itemId: first.id, outcome: 'harmful', runId: 'run' }],
    });
    expect(after.recalled?.items[0]?.id).toBe(other?.id);
    expect((await builder.build(request)).recalled?.items[0]?.id).toBe(first?.id);
    expect(await memoryItems.query({ scope })).toEqual(before);
  } finally {
    await memoryAdapter.disconnect();
  }
});
