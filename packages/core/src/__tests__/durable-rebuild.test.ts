import { describe, expect, it } from 'vitest';
import { InMemoryAdapter } from '@cogitator-ai/memory';
import {
  ErrorCode,
  type DurableRunMark,
  type DurableRunRecord,
  type MemoryEntry,
  type Message,
  type RunCheckpoint,
  type ToolCall,
} from '@cogitator-ai/types';
import { rebuildDurableRun } from '../cogitator/durable-runs';

const usage = {
  inputTokens: 1,
  outputTokens: 1,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};
const user = (content: string): Message => ({ role: 'user', content });
const call = (id: string): ToolCall => ({ id, name: 'work', arguments: {} });
const asks = (...calls: ToolCall[]): Message =>
  ({ role: 'assistant', content: '', toolCalls: calls }) as Message;
const texts = (messages: readonly Message[]) => messages.map((message) => message.content);

function record(
  checkpoint: Partial<RunCheckpoint>,
  rest: Partial<DurableRunRecord> = {}
): DurableRunRecord {
  return {
    runId: 'r1',
    threadId: 't1',
    agentId: 'agent-1',
    agentName: 'clerk',
    checkpoint: {
      version: 1,
      status: 'running',
      runId: 'r1',
      agentId: 'agent-1',
      threadId: 't1',
      model: 'mock/m',
      input: 'Go',
      messages: [],
      toolCalls: [],
      turn: { toolCalls: [], decisions: {} },
      iterations: 1,
      lastToolCallSignature: 'work:{}',
      usage,
      reasoning: [],
      startedAt: Date.now(),
      ...checkpoint,
    },
    journal: [],
    savedAt: 900,
    ...rest,
  };
}

async function memoryWith(
  ...messages: [Message, Record<string, unknown>?][]
): Promise<{ memory: InMemoryAdapter; ids: string[] }> {
  const memory = new InMemoryAdapter({ provider: 'memory' });
  await memory.connect();
  await memory.createThread('agent-1', {}, 't1');
  const ids: string[] = [];
  for (const [message, metadata] of messages) {
    const added = await memory.addEntry({
      threadId: 't1',
      message,
      tokenCount: 1,
      ...(metadata && { metadata }),
    } as Omit<MemoryEntry, 'id' | 'createdAt'>);
    if (!added.success) throw new Error(added.error);
    ids.push(added.data.id);
  }
  return { memory, ids };
}

describe('the messages of a recovered run', () => {
  it('come back in their order from the base, the log and the checkpoint', async () => {
    const { memory, ids } = await memoryWith([user('logged 1')], [user('logged 3')]);
    const rebuilt = await rebuildDurableRun(
      record(
        {
          messages: [user('kept 2'), user('kept 4')],
          compact: {
            base: 1,
            logged: [
              { at: 1, entryId: ids[0]! },
              { at: 3, entryId: ids[1]! },
            ],
            calls: [],
          },
        },
        { base: [user('base 0'), user('of a save that never finished')] }
      ),
      memory
    );

    expect(texts(rebuilt.checkpoint.messages)).toEqual([
      'base 0',
      'logged 1',
      'kept 2',
      'logged 3',
      'kept 4',
    ]);
    expect(rebuilt.checkpoint).not.toHaveProperty('compact');
  });

  it.each([
    ['its base is shorter than it says', { base: 2, logged: [], calls: [] }, 'missing'],
    [
      'an entry of its log is gone',
      { base: 1, logged: [{ at: 1, entryId: 'no-such-entry' }], calls: [] },
      'no-such-entry',
    ],
    [
      'a tool call it points at is not there',
      { base: 1, logged: [], calls: [{ at: 0, index: 0 }] },
      'tool call of message 0',
    ],
  ])('are refused, not guessed, when %s', async (_name, compact, why) => {
    const { memory } = await memoryWith();
    const refused = await rebuildDurableRun(
      record({ compact }, { base: [user('base')] }),
      memory
    ).catch((error: unknown) => error);

    expect(refused).toMatchObject({ code: ErrorCode.VALIDATION_ERROR, details: { runId: 'r1' } });
    expect((refused as Error).message).toContain(why);
  });

  it('are refused when they are in a log that cannot be read', async () => {
    const { memory, ids } = await memoryWith([user('logged')]);
    const kept = record({
      compact: { base: 0, logged: [{ at: 0, entryId: ids[0]! }], calls: [] },
    });
    await expect(rebuildDurableRun(kept, undefined)).rejects.toThrow('this runtime lacks');

    const down = async () => ({ success: false as const, error: 'the database is down' });
    const { getEntry } = memory;
    memory.getEntry = down;
    await expect(rebuildDurableRun(kept, memory)).rejects.toThrow('the database is down');
    memory.getEntry = getEntry;
    memory.getEntries = down;
    await expect(rebuildDurableRun(kept, memory)).rejects.toThrow('the database is down');
  });
});

describe('what a run wrote to its log after its last checkpoint', () => {
  const compact = { base: 1, logged: [], calls: [], written: 0, tag: 'r1/a' };
  const base = [user('Go')];

  it('counts as its next turn, with what it spent', async () => {
    const spent = { ...usage, inputTokens: 50 };
    const { memory } = await memoryWith(
      [asks(call('c1')), { durableRun: 'r1/a', runUsage: spent, finishReason: 'tool_calls' }],
      [user('of another run'), { durableRun: 'r2/a' }],
      [user('of a run whose id starts the same'), { durableRun: 'r11/a' }]
    );
    const { checkpoint } = await rebuildDurableRun(record({ compact }, { base }), memory);

    expect(checkpoint.messages).toHaveLength(2);
    expect(checkpoint).toMatchObject({
      iterations: 2,
      usage: { inputTokens: 50 },
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'c1' }],
      turn: { toolCalls: [{ id: 'c1' }], decisions: {}, completed: [] },
    });
  });

  it('goes on from the budget spent with its last answer, or adds what its journal charged', async () => {
    const spending = (costUsd: number, toolCalls: number) =>
      ({
        spent: { costUsd, tokens: 0, toolCalls, agents: {} },
        recorded: { costUsd: 0, tokens: 0, toolCalls: 0 },
      }) as NonNullable<RunCheckpoint['budget']>;
    const kept = spending(1, 2);
    const journal: DurableRunMark[] = [{ kind: 'charged', agent: 'clerk', toolCalls: 3 }];
    const charged = await rebuildDurableRun(record({ budget: kept }, { journal }), undefined);
    expect(charged.checkpoint.budget?.spent).toMatchObject({
      costUsd: 1,
      toolCalls: 5,
      agents: { clerk: { toolCalls: 3 } },
    });
    expect(kept).toEqual(spending(1, 2));

    const { memory } = await memoryWith([
      asks(call('c1')),
      { durableRun: 'r1/a', runBudget: spending(4, 6) },
    ]);
    const answered = await rebuildDurableRun(record({ compact, budget: kept }, { base }), memory);
    expect(answered.checkpoint.budget).toEqual(spending(4, 6));
  });

  it('leaves the usage, budget and finish reason of the checkpoint when its own cannot be read', async () => {
    const budget = { spent: {}, recorded: {} } as unknown as NonNullable<RunCheckpoint['budget']>;
    for (const metadata of [
      { runUsage: 'a lot', runBudget: 'a lot', finishReason: 'tired' },
      { runUsage: { inputTokens: 5 }, runBudget: { spent: {} }, finishReason: 7 },
      { runUsage: null, runBudget: null, finishReason: null },
      { runBudget: { spent: null, recorded: {} } },
    ]) {
      const { memory } = await memoryWith([
        { role: 'assistant', content: 'done' },
        { durableRun: 'r1/a', ...metadata },
      ]);
      const { checkpoint } = await rebuildDurableRun(
        record({ compact, budget, finishReason: 'length' }, { base }),
        memory
      );
      expect(checkpoint).toMatchObject({ usage, budget, finishReason: 'length', iterations: 2 });
    }
  });

  it('does not count the entries its checkpoint has already, nor an interrupted reply', async () => {
    const { memory } = await memoryWith(
      [{ role: 'assistant', content: 'kept' }, { durableRun: 'r1/a' }],
      [
        { role: 'assistant', content: 'cut o' },
        { durableRun: 'r1/a', interrupted: true },
      ]
    );
    const { checkpoint, answered } = await rebuildDurableRun(
      record({ compact: { ...compact, written: 1 } }, { base }),
      memory
    );
    expect(texts(checkpoint.messages)).toEqual(['Go']);
    expect(checkpoint.iterations).toBe(1);
    expect(answered).toBeUndefined();
  });
});

describe('a queued message a run had delivered when it stopped', () => {
  const queued = { kind: 'followUp' as const, content: 'And then?', id: 'q1' };
  const other = { kind: 'steer' as const, content: 'Faster', id: 'q2' };
  const recovered = async (kind: 'followUp' | 'inject') => {
    const { memory } = await memoryWith([
      user('And then?'),
      { durableRun: 'r1/a', queued: kind, queuedId: 'q1', iterationLimit: 7 },
    ]);
    const message = { ...queued, kind };
    return rebuildDurableRun(
      record(
        {
          compact: { base: 1, logged: [], calls: [], written: 0, tag: 'r1/a' },
          queued: [message, other],
        },
        {
          base: [user('Go')],
          journal: [{ kind: 'delivered', queued: message, messages: [user('And then?')] }],
        }
      ),
      memory
    );
  };

  it('is in the conversation once, though its log and its journal both have it', async () => {
    const { checkpoint, queued: waiting } = await recovered('followUp');
    expect(texts(checkpoint.messages)).toEqual(['Go', 'And then?']);
    expect(waiting).toEqual([other]);
    expect(checkpoint).toMatchObject({ iterationLimit: 7, lastToolCallSignature: '' });
  });

  it('leaves the guard against a repeated call as it was when it was only injected', async () => {
    expect((await recovered('inject')).checkpoint.lastToolCallSignature).toBe('work:{}');
  });

  it('is found by its text in a log that kept no id', async () => {
    const { memory } = await memoryWith([
      user('And then?'),
      { durableRun: 'r1/a', queued: 'steer' },
    ]);
    const { queued: waiting } = await rebuildDurableRun(
      record(
        {
          compact: { base: 0, logged: [], calls: [], written: 0, tag: 'r1/a' },
          queued: [other, { kind: 'steer', content: 'And then?' }],
        },
        {}
      ),
      memory
    );
    expect(waiting).toEqual([other]);
  });
});

describe('the calls of the last turn of a recovered run', () => {
  const calls = [call('back'), call('lost'), call('never')];
  const settledBy = async (journal: DurableRunMark[], more: Message[] = []) => {
    const { repairs, checkpoint } = await rebuildDurableRun(
      record(
        {
          messages: [user('Go'), asks(...calls), ...more],
          toolCalls: calls,
          turn: { toolCalls: calls, decisions: {} },
        },
        { journal }
      ),
      undefined
    );
    return {
      repairs: repairs.map(({ toolCall, result }) => [toolCall.id, result.error ?? result.result]),
      completed: checkpoint.turn.completed,
    };
  };
  const finished = (id: string, name = 'work'): DurableRunMark => ({
    kind: 'finished',
    toolCallId: id,
    result: { callId: id, name, result: `${id} ran` },
  });

  it('are answered by what is known of each, none of them left to run after a lost one', async () => {
    expect(
      await settledBy([
        { kind: 'started', toolCallId: 'back' },
        { kind: 'started', toolCallId: 'lost' },
        finished('back'),
      ])
    ).toEqual({
      repairs: [
        ['back', 'back ran'],
        ['lost', expect.stringMatching(/unknown/i)],
        ['never', expect.stringMatching(/before/i)],
      ],
      completed: ['back', 'lost', 'never'],
    });
  });

  it('are left to run when they never started and none was lost', async () => {
    expect(await settledBy([finished('back')])).toEqual({
      repairs: [['back', 'back ran']],
      completed: ['back'],
    });
  });

  it('are not answered again when the conversation has their answer', async () => {
    const answered: Message = { role: 'tool', content: 'ran', toolCallId: 'back', name: 'work' };
    expect(await settledBy([finished('back')], [answered])).toEqual({
      repairs: [],
      completed: ['back'],
    });
  });

  it('take the answers an earlier recovery wrote to the log, and no others', async () => {
    const toolAnswer = (id: string): Message => ({
      role: 'tool',
      content: `${id} settled`,
      toolCallId: id,
      name: 'work',
    });
    const { memory, ids } = await memoryWith(
      [toolAnswer('back'), { durableRun: 'r1/a' }],
      [asks(...calls), { durableRun: 'r1/a' }],
      [toolAnswer('back'), { durableRun: 'r1/b' }],
      [toolAnswer('of no call'), { durableRun: 'r1/b' }],
      [user('no answer'), { durableRun: 'r1/b' }]
    );
    const { checkpoint, repairs } = await rebuildDurableRun(
      record(
        {
          compact: {
            base: 1,
            logged: [{ at: 1, entryId: ids[1]! }],
            calls: calls.map((_, index) => ({ at: 1, index })),
            written: 2,
            tag: 'r1/a',
          },
          turn: { toolCalls: calls, decisions: {} },
        },
        { base: [user('Go')], journal: [finished('back'), finished('lost')] }
      ),
      memory
    );

    expect(texts(checkpoint.messages)).toEqual(['Go', '', 'back settled']);
    expect(checkpoint.toolCalls).toEqual(calls);
    expect(repairs.map(({ toolCall }) => toolCall.id)).toEqual(['lost']);
    expect(checkpoint.turn.completed).toEqual(['back', 'lost']);
  });
});

describe('what a recovered run waited for', () => {
  const queued = { kind: 'followUp' as const, content: 'And then?', id: 'q1' };

  it('is the messages of the last note, without those delivered since', async () => {
    const other = { kind: 'steer' as const, content: 'Faster', id: 'q2' };
    const rebuilt = await rebuildDurableRun(
      record(
        { queued: [{ kind: 'steer', content: 'an old one', id: 'q0' }], iterationLimit: 3 },
        {
          journal: [
            { kind: 'queue', pending: [queued, other] },
            { kind: 'delivered', queued, messages: [user('And then?')], iterationLimit: 9 },
          ],
        }
      ),
      undefined
    );
    expect(rebuilt.queued).toEqual([other]);
    expect(texts(rebuilt.checkpoint.messages)).toEqual(['And then?']);
    expect(rebuilt.checkpoint).toMatchObject({ iterationLimit: 9, lastToolCallSignature: '' });
  });

  it('never lowers the iteration limit, and keeps the closing turn unless a message woke the run', async () => {
    const at = async (iterationLimit?: number) =>
      (
        await rebuildDurableRun(
          record(
            { iterationLimit: 10, closingTurn: true },
            {
              journal: [
                {
                  kind: 'delivered',
                  queued,
                  messages: [],
                  ...(iterationLimit !== undefined && { iterationLimit }),
                },
              ],
            }
          ),
          undefined
        )
      ).checkpoint;
    expect(await at(4)).toMatchObject({ iterationLimit: 10 });
    expect(await at(4)).not.toHaveProperty('closingTurn');
    expect(await at()).toMatchObject({ iterationLimit: 10, closingTurn: true });
  });

  it.each([
    [1, false],
    [2, true],
  ])(
    'is an answer of the queue of the provider only for a turn to come (%s: %s)',
    async (iteration, kept) => {
      const { checkpoint } = await rebuildDurableRun(
        record(
          { iterations: 1 },
          {
            journal: [{ kind: 'queuedResponse', responseId: 'resp', model: 'mock/m', iteration }],
          }
        ),
        undefined
      );
      expect(checkpoint.queuedResponse?.responseId).toBe(kept ? 'resp' : undefined);
    }
  );
});
