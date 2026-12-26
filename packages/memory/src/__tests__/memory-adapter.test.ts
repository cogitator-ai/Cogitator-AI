import { describe, it, expect, vi } from 'vitest';
import type { MemoryEntry, MemoryFileVersion, MemoryResult } from '@cogitator-ai/types';
import { MEMORY_FILE_CONFLICT } from '@cogitator-ai/types';
import { InMemoryAdapter } from '../adapters/memory';
import { BaseMemoryAdapter, redactedEntry } from '../adapters/base';

function unwrap<T>(result: MemoryResult<T>): T {
  if (!result.success) throw new Error(result.error);
  return result.data;
}

describe('InMemoryAdapter with maxEntries', () => {
  async function limitedTo(maxEntries: number) {
    const adapter = new InMemoryAdapter({ provider: 'memory', maxEntries });
    unwrap(await adapter.createThread('agent', {}, 't'));
    const add = async (content: string, parentId?: string) =>
      unwrap(
        await adapter.addEntry({
          threadId: 't',
          message: { role: 'user', content },
          tokenCount: 1,
          ...(parentId !== undefined && { parentId }),
        })
      );
    const contents = async () =>
      unwrap(await adapter.getEntries({ threadId: 't' })).map((entry) => entry.message.content);
    return { adapter, add, contents };
  }

  it('drops the oldest entries, also under appends made at once, and reports them', async () => {
    const { adapter, add, contents } = await limitedTo(3);
    const oldest = await add('m0');
    const deleted: string[] = [];
    adapter.onChange((change) => {
      if (change.type === 'entry-deleted') deleted.push(change.entryId);
    });

    await Promise.all(Array.from({ length: 7 }, (_, i) => add(`m${i + 1}`)));

    expect(await contents()).toEqual(['m5', 'm6', 'm7']);
    const path = unwrap(await adapter.getPath({ threadId: 't' }));
    expect(path.map((entry) => entry.message.content)).toEqual(['m5', 'm6', 'm7']);
    expect(path[0].parentId).toBeNull();
    expect(deleted).toHaveLength(5);
    expect(deleted[0]).toBe(oldest.id);
  });

  it('keeps the entry a new one goes after, evicting another branch', async () => {
    const { adapter, add, contents } = await limitedTo(3);
    const a = await add('a');
    const b = await add('b');
    await add('c');
    unwrap(await adapter.checkout('t', a.id));

    const d = await add('d', b.id);

    expect(d.parentId).toBe(b.id);
    const path = unwrap(await adapter.getPath({ threadId: 't', leafId: d.id }));
    expect(path.map((entry) => entry.message.content)).toEqual(['a', 'b', 'd']);
    expect(await contents()).toEqual(['a', 'b', 'd']);
  });

  it('evicts what lies off the active branch before what the conversation stands on', async () => {
    const { adapter, add, contents } = await limitedTo(4);
    const root = await add('root');
    await add('left');
    await add('left again');
    unwrap(await adapter.checkout('t', root.id));
    await add('right');

    await add('right again');
    await add('right at last');

    expect(await contents()).toEqual(['root', 'right', 'right again', 'right at last']);
    const path = unwrap(await adapter.getPath({ threadId: 't' }));
    expect(path.map((entry) => entry.message.content)).toEqual(await contents());
  });
});

describe('InMemoryAdapter', () => {
  const file: MemoryFileVersion = {
    id: 'v1',
    scope: { agentId: 'agent' },
    path: '/memories/a.md',
    sequence: 1,
    content: 'x',
    sha256: 'hash',
    previousId: null,
    author: 'user',
    createdAt: new Date(0),
  };

  it('forgets everything on disconnect', async () => {
    const adapter = new InMemoryAdapter();
    const seenAt = new Date(0);
    unwrap(await adapter.createThread('agent', {}, 't'));
    const { id } = unwrap(
      await adapter.addEntry({
        threadId: 't',
        message: { role: 'user', content: 'x' },
        tokenCount: 1,
      })
    );
    unwrap(await adapter.putFileVersions([file]));
    unwrap(
      await adapter.putEntity({
        id: 'e1',
        scope: { agentId: 'agent' },
        name: 'Ana',
        aliases: [],
        firstSeenAt: seenAt,
        lastSeenAt: seenAt,
      })
    );
    unwrap(
      await adapter.putItem({
        id: 'i1',
        kind: 'fact',
        content: 'x',
        trust: 'user',
        confidence: 1,
        verified: true,
        status: 'active',
        scope: { agentId: 'agent' },
        evidence: [],
        saidAt: seenAt,
        sessionAt: seenAt,
        recordedAt: seenAt,
      })
    );

    unwrap(await adapter.disconnect());

    expect(adapter.stats).toEqual({ threads: 0, entries: 0 });
    expect(unwrap(await adapter.getEntry(id))).toBeNull();
    expect(unwrap(await adapter.getEntries({ threadId: 't' }))).toEqual([]);
    expect(unwrap(await adapter.findFileVersions({ agentId: 'agent' }))).toEqual([]);
    expect(unwrap(await adapter.findItems({ agentId: 'agent' }))).toEqual([]);
    expect(unwrap(await adapter.findEntities({ agentId: 'agent' }))).toEqual([]);
    expect((await adapter.putFileVersions([file])).success).toBe(true);
  });

  it('fails a write of what cannot be stored, leaving what it holds as it was', async () => {
    const adapter = new InMemoryAdapter();
    const circular: Record<string, unknown> = { run: () => undefined };
    circular.self = circular;
    const message = { role: 'user' as const, content: 'x' };
    unwrap(await adapter.createThread('agent', { kept: true }, 't'));

    for (const result of [
      await adapter.createThread('agent', circular, 't'),
      await adapter.updateThread('t', circular),
      await adapter.addEntry({ threadId: 't', message, tokenCount: 1, metadata: circular }),
    ]) {
      expect(result.success ? '' : result.error).toContain('Cannot store the');
    }
    expect(unwrap(await adapter.getThread('t'))?.metadata).toEqual({ kept: true });
    expect(unwrap(await adapter.getEntries({ threadId: 't' }))).toEqual([]);
  });

  it('keeps the conversation of a thread created again', async () => {
    const adapter = new InMemoryAdapter();
    const first = unwrap(await adapter.createThread('agent', { a: 1 }, 't'));
    const message = { role: 'user' as const, content: 'x' };
    const { id } = unwrap(await adapter.addEntry({ threadId: 't', message, tokenCount: 1 }));

    const again = unwrap(await adapter.createThread('agent', { b: 2 }, 't'));

    expect(again).toMatchObject({
      metadata: { b: 2 },
      activeLeafId: id,
      createdAt: first.createdAt,
    });
    expect(unwrap(await adapter.getPath({ threadId: 't' })).map((entry) => entry.id)).toEqual([id]);
    expect(unwrap(await adapter.getEntries({ threadId: 't' }))).toHaveLength(1);
  });

  it('refuses two versions for one place in one change, keeping neither', async () => {
    const adapter = new InMemoryAdapter();

    expect(await adapter.putFileVersions([file, { ...file, id: 'v2' }])).toEqual({
      success: false,
      error: MEMORY_FILE_CONFLICT,
    });
    expect(unwrap(await adapter.findFileVersions({ agentId: 'agent' }))).toEqual([]);
  });
});

describe('the order of entries', () => {
  it('holds for entries saved in one millisecond, or after the clock went back', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 5_000 });
    try {
      const adapter = new InMemoryAdapter();
      unwrap(await adapter.createThread('agent', {}, 't'));
      unwrap(await adapter.createThread('agent', {}, 'other'));
      const times: number[] = [];
      const add = async (threadId: string) =>
        unwrap(
          await adapter.addEntry({
            threadId,
            message: { role: 'user', content: 'x' },
            tokenCount: 1,
          })
        ).createdAt.getTime();
      for (const now of [5_000, 5_000, 4_000, 9_000]) {
        vi.setSystemTime(now);
        times.push(await add('t'));
      }

      expect(times).toEqual([5_000, 5_001, 5_002, 9_000]);
      vi.setSystemTime(6_000);
      expect(await add('other')).toBe(6_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends a path a damaged store leads round in a circle', async () => {
    const adapter = new InMemoryAdapter();
    unwrap(await adapter.createThread('agent', {}, 't'));
    const message = { role: 'user' as const, content: 'x' };
    const first = unwrap(await adapter.addEntry({ threadId: 't', message, tokenCount: 1 }));
    const second = unwrap(await adapter.addEntry({ threadId: 't', message, tokenCount: 1 }));
    const read = adapter.getEntry.bind(adapter);
    vi.spyOn(adapter, 'getEntry').mockImplementation(async (id) => {
      const entry = unwrap(await read(id));
      return {
        success: true,
        data: entry && { ...entry, parentId: id === first.id ? second.id : first.id },
      };
    });

    const path = unwrap(await adapter.getPath({ threadId: 't' }));

    expect(path.map((entry) => entry.id)).toEqual([first.id, second.id]);
  });
});

describe('redactedEntry', () => {
  const entry = (fields: Partial<MemoryEntry>): MemoryEntry => ({
    id: 'e',
    threadId: 't',
    message: { role: 'user', content: 'SECRET' },
    tokenCount: 100,
    createdAt: new Date(0),
    ...fields,
  });
  const redaction = { at: new Date('2026-01-01'), reason: 'asked to' };

  it('keeps nothing a message, a tool call or a tool result said', () => {
    const call = {
      id: 'c1',
      name: 'mail',
      arguments: { to: 'SECRET' },
      argumentsError: 'SECRET',
      replay: { text: 'SECRET' },
    } as unknown as NonNullable<MemoryEntry['toolCalls']>[number];
    const redacted = redactedEntry(
      entry({
        message: { role: 'user', content: 'SECRET', name: 'SECRET' },
        toolCalls: [call],
        toolResults: [
          { callId: 'c1', name: 'mail', result: 'SECRET', error: 'SECRET' },
          { callId: 'c2', name: 'mail', result: 'SECRET' },
        ],
        metadata: { runId: 'r1' },
      }),
      redaction
    );

    expect(JSON.stringify(redacted)).not.toContain('SECRET');
    expect(redacted).toMatchObject({
      toolCalls: [{ id: 'c1', name: 'mail', arguments: {} }],
      tokenCount: 4,
      metadata: {
        runId: 'r1',
        redacted: { at: '2026-01-01T00:00:00.000Z', reason: 'asked to' },
      },
    });
    expect(redacted?.toolResults?.[1]).not.toHaveProperty('error');
  });

  it('keeps calls inside the message and the name of the tool that answered readable', () => {
    const assistant = {
      role: 'assistant',
      content: 'SECRET',
      toolCalls: [{ id: 'c1', name: 'mail', arguments: { to: 'SECRET' } }],
    } as MemoryEntry['message'];

    expect(redactedEntry(entry({ message: assistant }), redaction)?.message).toEqual({
      role: 'assistant',
      content: '[redacted]',
      toolCalls: [{ id: 'c1', name: 'mail', arguments: {} }],
    });
    expect(
      redactedEntry(
        entry({
          type: 'tool_result',
          message: { role: 'tool', content: 'SECRET', name: 'mail', toolCallId: 'c1' },
          tokenCount: 2,
        }),
        { at: redaction.at }
      )
    ).toMatchObject({
      message: { role: 'tool', content: '[redacted]', name: 'mail', toolCallId: 'c1' },
      tokenCount: 2,
      metadata: { redacted: { at: '2026-01-01T00:00:00.000Z' } },
    });
  });
});

describe('BaseMemoryAdapter', () => {
  it('has no health check, so an adapter without one is not taken for a healthy one', () => {
    expect('healthCheck' in BaseMemoryAdapter.prototype).toBe(false);
  });
});
