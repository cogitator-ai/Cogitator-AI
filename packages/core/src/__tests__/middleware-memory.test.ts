import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HISTORY_ENTRY_TYPES,
  InMemoryAdapter,
  MemoryItems,
  type SummarizeFn,
} from '@cogitator-ai/memory';
import { createMockRunResult } from '@cogitator-ai/test-utils';
import type {
  MemoryAdapter,
  MemoryBriefConfig,
  MemoryCompactionConfig,
  MemoryEntry,
  MemoryExtractionConfig,
  Message,
  ModelTurnUpdate,
  RunMemoryPlace,
  RunMiddleware,
  RunMiddlewareContext,
} from '@cogitator-ai/types';
import { getLogger } from '../logger';
import { memoryBriefMiddleware, type BriefPlace } from '../middleware/memory-brief';
import { memoryCompactionMiddleware } from '../middleware/memory-compaction';
import { memoryUpkeepMiddleware, upkeepScope } from '../middleware/memory-consolidation';
import { EXTRACTION_CURSOR, memoryExtractionMiddleware } from '../middleware/memory-extraction';

const MINUTE = 60_000;

let memory: InMemoryAdapter;
let warned: string[];
beforeEach(async () => {
  memory = new InMemoryAdapter({ provider: 'memory' });
  await memory.connect();
  await memory.createThread('worker', {}, 't');
  warned = [];
  vi.spyOn(getLogger(), 'warn').mockImplementation((message) => void warned.push(message));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function say(content: string, extra: Partial<MemoryEntry> & { activate?: boolean } = {}) {
  const added = await memory.addEntry({
    threadId: 't',
    message: { role: 'user', content },
    tokenCount: content.length,
    ...extra,
  });
  if (!added.success) throw new Error(added.error);
  return added.data;
}

interface Ending {
  status?: 'completed' | 'paused';
  userId?: string;
  signal?: AbortSignal;
}

/** Ends a run that wrote up to `leaf` after `branchPoint` */
async function end(
  middleware: RunMiddleware,
  leaf: MemoryEntry | undefined,
  branchPoint: string | null = null,
  { status = 'completed', userId, signal }: Ending = {}
) {
  const place: RunMemoryPlace = { threadId: 't', branchPoint, ...(leaf && { leafId: leaf.id }) };
  const context: RunMiddlewareContext = {
    runId: 'run',
    agentId: 'worker',
    agentName: 'worker',
    iteration: 1,
    signal: signal ?? new AbortController().signal,
    state: new Map(),
    ...(userId !== undefined && { userId }),
  };
  await middleware.afterRun!(
    {
      status,
      result: { ...createMockRunResult('done'), memory: place },
      model: 'mock/m',
      memoryAgentId: 'worker',
    },
    context
  );
}

describe('memory extraction after a run', () => {
  /** The transcripts the model read */
  let read: string[];
  let prompts: string[];
  let models: string[];
  /** Runs before the model answers, for what happens meanwhile */
  let meanwhile: () => Promise<unknown>;
  beforeEach(() => {
    read = [];
    prompts = [];
    models = [];
    meanwhile = async () => undefined;
  });

  /** Remembers every message that says "note <word>" */
  const summarize: SummarizeFn = async (messages, options) => {
    const transcript = String(messages[0].content);
    read.push(transcript);
    prompts.push(options?.prompt ?? '');
    await meanwhile();
    return JSON.stringify(
      [...transcript.matchAll(/^\[(\d+)\][^\n]*(note (\w+))/gm)].map(([, index, quote, word]) => ({
        kind: 'event',
        content: `They said ${word}`,
        subject: word,
        confidence: 0.9,
        evidence: [{ message: Number(index), quote }],
      }))
    );
  };

  const extraction = (config: Partial<MemoryExtractionConfig> = {}, adapter?: MemoryAdapter) =>
    memoryExtractionMiddleware(config, {
      memory: () => adapter ?? memory,
      summarizer: (model) => {
        models.push(model);
        return summarize;
      },
    });

  const remembered = async (scope: { userId?: string; threadId?: string } = {}) => {
    const items = await new MemoryItems({ adapter: memory }).query({
      scope: { agentId: 'worker', ...scope },
    });
    return items.map((item) => item.subject).sort();
  };

  const cursor = async () => {
    const thread = await memory.getThread('t');
    return thread.success ? thread.data?.metadata[EXTRACTION_CURSOR] : undefined;
  };

  it('reads each entry of a long thread once, however many pages it takes', async () => {
    const first = await say('note start');
    const middleware = extraction();
    await end(middleware, first, null, { userId: 'u' });
    let leaf = first;
    for (let index = 0; index < 450; index++) leaf = await say(`line ${index}.`);
    await end(middleware, leaf, first.id, { userId: 'u' });
    const lines = read
      .slice(1)
      .join('\n')
      .match(/line \d+\./g)!;
    expect(new Set(lines).size).toBe(450);
    expect(read.slice(1).join('\n')).not.toContain('note start');
    expect(await cursor()).toMatchObject({ through: leaf.id });
  });

  it('starts at the run on a thread that was never extracted, not at its history', async () => {
    const old = await say('note old');
    const leaf = await say('note fresh');
    await end(extraction(), leaf, old.id, { userId: 'u' });
    expect(await remembered({ userId: 'u' })).toEqual(['fresh']);
  });

  it('starts at the run again when its place is on a branch that was left', async () => {
    const root = await say('note root');
    const left = await say('note left');
    const middleware = extraction();
    await end(middleware, left, null, { userId: 'u' });
    const other = await say('note other', { parentId: root.id });
    await end(middleware, other, root.id, { userId: 'u' });
    expect(read).toHaveLength(2);
    expect(read[1]).toContain('note other');
    expect(read[1]).not.toMatch(/note (root|left)/);
  });

  it.each<[string, Ending]>([
    ['paused', { status: 'paused' }],
    ['was aborted', { signal: AbortSignal.abort() }],
  ])('reads nothing of a run that %s', async (_label, ending) => {
    await end(extraction(), await say('note x'), null, ending);
    expect(read).toEqual([]);
    expect(await cursor()).toBeUndefined();
  });

  it('reads nothing of a run that kept nothing, or of an unknown thread', async () => {
    await end(extraction(), undefined);
    const leaf = await say('note x');
    await memory.deleteThread('t');
    await end(extraction(), leaf);
    expect(read).toEqual([]);
  });

  it('writes nothing that stands on an entry deleted or redacted while the model answered', async () => {
    const kept = await say('note kept');
    const redacted = await say('note redacted');
    const leaf = await say('note deleted');
    const last = await say('bye');
    meanwhile = async () => {
      await memory.redactEntry(redacted.id, { at: new Date() });
      await memory.deleteEntry(leaf.id);
    };
    await end(extraction(), last, null, { userId: 'u' });
    expect(read[0]).toContain(kept.message.content);
    expect(await remembered({ userId: 'u' })).toEqual(['kept']);
  });

  it('writes nothing of a branch that was left while the model answered', async () => {
    const leaf = await say('note gone');
    meanwhile = () => say('another way', { parentId: null });
    await end(extraction(), leaf, null, { userId: 'u' });
    expect(read).toHaveLength(1);
    expect(await remembered({ userId: 'u' })).toEqual([]);
  });

  it.each<[MemoryExtractionConfig['scope'], string | undefined, object]>([
    [undefined, 'alice', { userId: 'alice' }],
    ['user', undefined, { threadId: 't' }],
    ['thread', 'alice', { userId: 'alice', threadId: 't' }],
    ['agent', 'alice', {}],
    ['agent', undefined, {}],
  ])('with the scope %s for the user %s keeps items under %j', async (scope, userId, expected) => {
    const middleware = extraction(scope === undefined ? {} : { scope });
    await end(middleware, await say('note it'), null, userId === undefined ? {} : { userId });
    const found = await memory.findItems({ agentId: 'worker' });
    if (!found.success) throw new Error(found.error);
    expect(found.data.map((item) => item.scope)).toEqual([{ agentId: 'worker', ...expected }]);
  });

  it.each([
    ['Asia/Tokyo', 'UTC'],
    ['Nowhere/City', 'Asia/Tokyo'],
  ])(
    'dates the conversation in the zone of the thread %s, else the configured %s',
    async (zone, timeZone) => {
      await memory.updateThread('t', { timeZone: zone });
      const leaf = await say('note it', { createdAt: new Date('2026-03-02T23:00:00Z') });
      await end(extraction({ timeZone }), leaf);
      expect(read[0]).toContain('2026-03-03');
    }
  );

  it('asks the model and with the prompt it is configured with', async () => {
    await end(extraction(), await say('note a'));
    await end(extraction({ model: 'mock/small', prompt: 'Only pets.' }), await say('note b'));
    expect(models).toEqual(['mock/m', 'mock/small']);
    expect(prompts[0]).not.toContain('Only pets.');
    expect(prompts[1]).toContain('Only pets.');
  });

  it('waits a minute after a failure, twice as long after the next, and forgets it once it worked', async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    let down = true;
    meanwhile = async () => {
      if (down) throw new Error('down');
    };
    const middleware = extraction();
    const leaf = await say('note it');
    const triesAfter = async (wait: number) => {
      vi.setSystemTime(Date.now() + wait);
      const before = read.length;
      await end(middleware, leaf, null, { userId: 'u' });
      return read.length > before;
    };
    expect(await triesAfter(0)).toBe(true);
    expect(await triesAfter(MINUTE - 1)).toBe(false);
    expect(await triesAfter(1)).toBe(true);
    expect(await triesAfter(2 * MINUTE - 1)).toBe(false);
    down = false;
    expect(await triesAfter(1)).toBe(true);
    expect(await remembered({ userId: 'u' })).toEqual(['it']);
    down = true;
    await say('note more');
    const next = await say('note last');
    await end(middleware, next, leaf.id, { userId: 'u' });
    const tries = read.length;
    vi.setSystemTime(Date.now() + MINUTE);
    await end(middleware, next, leaf.id, { userId: 'u' });
    expect(read.length).toBe(tries + 1);
  });

  it.each([-0.1, 1.1, NaN])('refuses an activationConfidence of %s', (activationConfidence) => {
    expect(() => extraction({ activationConfidence })).toThrow(/activationConfidence/);
  });

  it.each([
    [0.95, 0],
    [0.9, 1],
    [0, 1],
  ])('with an activationConfidence of %s activates %d of its items', async (value, active) => {
    await end(extraction({ activationConfidence: value }), await say('note it'), null, {
      userId: 'u',
    });
    expect(await remembered({ userId: 'u' })).toHaveLength(active);
  });
});

describe('memory compaction after a run', () => {
  let asked: { model: string; prompt?: string }[];
  let meanwhile: () => Promise<unknown>;
  let told: string[];
  let skip: boolean;
  beforeEach(() => {
    asked = [];
    told = [];
    skip = false;
    meanwhile = async () => undefined;
  });

  const compaction = (config: Partial<MemoryCompactionConfig> = {}) =>
    memoryCompactionMiddleware(config as MemoryCompactionConfig, {
      memory: () => memory,
      windowOf: () => 1_000,
      summarizer: (model) => async (_messages, options) => {
        asked.push({ model, ...(options?.prompt !== undefined && { prompt: options.prompt }) });
        await meanwhile();
        return '[{"kind":"task","status":"open","text":"Plan it","evidence":[{"message":0,"quote":"word"}]}]';
      },
      notices: {
        before: async (_context, { scope }) => {
          told.push(`before ${scope}`);
          return { skip };
        },
        after: async (_context, { scope }) => void told.push(`after ${scope}`),
      },
    });

  /** A thread of `turns` turns of about 100 tokens each */
  const fill = async (turns: number) => {
    let leaf!: MemoryEntry;
    for (let index = 0; index < turns; index++) {
      leaf = await say(`turn ${index} ${'word '.repeat(95)}`, { tokenCount: 100 });
    }
    return leaf;
  };

  const history = async () => {
    const path = await memory.getPath({ threadId: 't', types: HISTORY_ENTRY_TYPES });
    if (!path.success) throw new Error(path.error);
    return path.data;
  };
  const compacted = async () => (await history()).some((entry) => entry.type === 'compaction');

  it('keeps the conversation as it is below its share of the window, and compacts it at the share', async () => {
    const middleware = compaction({ at: 0.5 });
    await end(middleware, await fill(3));
    expect([await compacted(), told]).toEqual([false, []]);
    await end(middleware, await fill(3));
    expect([await compacted(), told]).toEqual([true, ['before thread', 'after thread']]);
  });

  it.each<[string, () => void, Ending]>([
    ['a middleware asked to skip it', () => (skip = true), {}],
    ['the run paused', () => undefined, { status: 'paused' }],
    ['the run was aborted', () => undefined, { signal: AbortSignal.abort() }],
  ])('compacts nothing when %s', async (_label, prepare, ending) => {
    prepare();
    await end(compaction({ at: 0.1 }), await fill(5), null, ending);
    expect(await compacted()).toBe(false);
    expect(asked).toEqual([]);
  });

  it('gives up without a retry later when the branch was left while the model answered', async () => {
    const leaf = await fill(8);
    meanwhile = () => say('another way', { parentId: null });
    const middleware = compaction({ at: 0.1, chapterTokens: 200, chapterConcurrency: 1 });
    await end(middleware, leaf);
    expect(asked).toHaveLength(1);
    expect(warned).toEqual([]);
    const entries = await memory.getEntries({ threadId: 't', types: 'all' });
    expect(entries.success && entries.data.some((entry) => entry.type === 'compaction')).toBe(
      false
    );
  });

  it('asks with the instructions of the settings and of beforeCompact, on the model for summaries', async () => {
    const seen: object[] = [];
    await end(
      compaction({
        at: 0.1,
        summaryModel: 'mock/small',
        summaryPrompt: 'Keep the names.',
        beforeCompact: (event) => {
          seen.push(event);
          return { instructions: 'Keep the dates.' };
        },
      }),
      await fill(5)
    );
    expect(seen).toEqual([{ threadId: 't', tokens: expect.any(Number), threshold: 100 }]);
    expect(asked[0].model).toBe('mock/small');
    expect(asked[0].prompt).toMatch(/Keep the names\.\s+Keep the dates\./);
  });

  it('waits a minute after a failure, then twice as long', async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    meanwhile = async () => {
      throw new Error('down');
    };
    const middleware = compaction({ at: 0.1 });
    const leaf = await fill(5);
    const triesAfter = async (wait: number) => {
      vi.setSystemTime(Date.now() + wait);
      const before = asked.length;
      await end(middleware, leaf);
      return asked.length > before;
    };
    expect(await triesAfter(0)).toBe(true);
    expect(await triesAfter(MINUTE - 1)).toBe(false);
    expect(await triesAfter(1)).toBe(true);
    expect(await triesAfter(2 * MINUTE - 1)).toBe(false);
    expect(await triesAfter(1)).toBe(true);
    expect(await compacted()).toBe(false);
  });

  it('does not count a compaction stopped with its run as a failure', async () => {
    const stop = new AbortController();
    meanwhile = async () => {
      stop.abort();
      throw new Error('aborted');
    };
    const middleware = compaction({ at: 0.1 });
    const leaf = await fill(5);
    await end(middleware, leaf, null, { signal: stop.signal });
    meanwhile = async () => undefined;
    await end(middleware, leaf);
    expect(asked).toHaveLength(2);
    expect(await compacted()).toBe(true);
  });

  it('keeps the compaction when afterCompact fails', async () => {
    await end(
      compaction({
        at: 0.1,
        afterCompact: () => {
          throw new Error('listener');
        },
      }),
      await fill(5)
    );
    expect(await compacted()).toBe(true);
  });

  it.each<[Partial<MemoryCompactionConfig>, RegExp]>([
    [{ at: 0 }, /memory\.compaction\.at/],
    [{ at: 1.1 }, /memory\.compaction\.at/],
    [{ at: NaN }, /memory\.compaction\.at/],
    [{ chapterTokens: 0 }, /chapterTokens/],
    [{ keepRecentTokens: -1 }, /keepRecentTokens/],
  ])('refuses %j', (config, error) => {
    expect(() => compaction(config)).toThrow(error);
  });
});

describe('memory brief before a run', () => {
  let read: string[];
  let asked: { model: string; maxTokens?: number; prompt?: string }[];
  beforeEach(() => {
    read = [];
    asked = [];
  });

  /** The turn after the brief of a run of `userId`, whose model quotes every source it reads */
  async function briefed(
    messages: Message[],
    {
      config = {},
      place = { threadId: 't' },
      userId,
      iteration = 1,
    }: {
      config?: MemoryBriefConfig;
      place?: BriefPlace;
      userId?: string;
      iteration?: number;
    } = {}
  ) {
    const middleware = memoryBriefMiddleware(config, {
      memory: () => memory,
      placeOf: () => place,
      summarizer: (model) => async (request, options) => {
        const sources = String(request[0].content);
        read.push(sources);
        asked.push({ model, maxTokens: options?.maxTokens, prompt: options?.prompt });
        return JSON.stringify(
          [...sources.matchAll(/ref="([^"]+)"[^>]*>\n(.*)/g)].map(([, source, quote]) => ({
            kind: 'knowledge',
            text: `Card of ${source}`,
            quote,
            source,
          }))
        );
      },
    });
    const update = (await middleware.beforeModel!(
      { messages, model: 'mock/m' },
      {
        runId: 'run',
        agentId: 'worker',
        agentName: 'worker',
        memoryAgentId: 'worker',
        iteration,
        signal: new AbortController().signal,
        state: new Map(),
        ...(userId !== undefined && { userId }),
      }
    )) as ModelTurnUpdate | undefined;
    return String(update?.messages?.at(-1)?.content ?? '');
  }

  const question: Message[] = [{ role: 'user', content: 'Which green tea do they like?' }];

  it('reads the memory of the user of the run and of nobody else', async () => {
    const items = new MemoryItems({ adapter: memory });
    for (const userId of ['alice', 'bob']) {
      await items.write([
        {
          kind: 'preference',
          content: `${userId} likes green tea`,
          scope: { agentId: 'worker', userId },
          confidence: 1,
          trust: 'user',
          status: 'active',
          saidAt: new Date(),
          sessionAt: new Date(),
          evidence: [],
        },
      ]);
    }
    await briefed(question, { userId: 'alice' });
    expect(read[0]).toContain('alice likes green tea');
    expect(read[0]).not.toContain('bob');
    expect(await briefed(question)).toBe('');
    expect(read).toHaveLength(1);
  });

  it('reads the branch of the run, without what the run wrote itself', async () => {
    const root = await say('I like green tea from Uji');
    const other = await say('I like green tea from Assam');
    const own = await say('Which green tea do they like?', { parentId: root.id });
    const card = await briefed(question, {
      place: { threadId: 't', leafId: own.id, ownAfter: root.id },
    });
    expect(card).toContain(`Card of turn:${root.id}`);
    expect(read[0]).not.toContain(other.id);
    expect(read[0]).not.toContain(own.id);
  });

  it.each<[string, Message[], object]>([
    ['a later turn of the run', question, { iteration: 2 }],
    ['a turn nobody asked', [{ role: 'assistant', content: 'green tea' }], {}],
  ])('asks no model for %s', async (_label, messages, options) => {
    await say('I like green tea from Uji');
    expect(await briefed(messages, options)).toBe('');
    expect(read).toEqual([]);
  });

  it('asks the model for summaries with its own prompt, for no more cards than set', async () => {
    await say('I like green tea from Uji');
    await say('And green tea from Kyoto');
    const turn = await briefed(question, {
      config: { model: 'mock/small', maxCards: 1, maxTokens: 50, prompt: 'Only drinks.' },
    });
    expect(turn.match(/Card of/g)).toHaveLength(1);
    expect(asked).toEqual([
      { model: 'mock/small', maxTokens: 50, prompt: expect.stringContaining('Only drinks.') },
    ]);
  });

  it.each<[MemoryBriefConfig, RegExp]>([
    [{ timeoutMs: 0 }, /timeoutMs/],
    [{ timeoutMs: Infinity }, /timeoutMs/],
    [{ maxTokens: 0 }, /maxTokens/],
    [{ maxTokens: 1.5 }, /maxTokens/],
    [{ maxCards: 0 }, /maxCards/],
    [{ maxCards: 1.5 }, /maxCards/],
    [{ maxCards: 5 }, /maxCards/],
  ])('refuses %j', async (config, error) => {
    await expect(briefed(question, { config })).rejects.toThrow(error);
  });
});

describe('memory upkeep between runs', () => {
  it.each([
    ['user', undefined, { threadId: 't' }],
    ['thread', 'alice', { userId: 'alice', threadId: 't' }],
    ['agent', 'alice', {}],
    ['agent', undefined, {}],
  ] as const)('with the scope %s for the user %s looks after %j', (scope, userId, expected) => {
    expect(
      upkeepScope('worker', scope, { threadId: 't', ...(userId !== undefined && { userId }) })
    ).toEqual({ agentId: 'worker', ...expected });
  });

  it.each([
    { consolidation: { maxChanges: -1 } },
    { consolidation: { maxSubjects: 0 } },
    { observations: { maxEntities: 0 } },
  ])('refuses %j', (config) => {
    const [name] = Object.values(config).flatMap((settings) => Object.keys(settings));
    expect(() =>
      memoryUpkeepMiddleware(config, { memory: () => memory, summarizer: () => async () => '' })
    ).toThrow(name);
  });
});
