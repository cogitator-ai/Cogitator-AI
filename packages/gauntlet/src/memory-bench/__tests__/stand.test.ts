import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect, vi } from 'vitest';
import type { EmbeddingService } from '@cogitator-ai/types';
import { answerCost, Budget, BudgetExceededError, budgetRefusal, callCost } from '../budget.js';
import { JudgeStore } from '../judge.js';
import { CachedEmbeddingService, RateLimitedEmbeddingService } from '../embeddings.js';
import { bootstrapInterval, markdownReport, summarize } from '../report.js';
import {
  answerInstructions,
  ANSWER_INSTRUCTIONS,
  evidenceRecall,
  mapConcurrent,
} from '../runner.js';
import { stratifiedSample } from '../sample.js';
import { runConsistencySuite } from '../consistency.js';
import type { BenchConversation, BenchScore } from '../types.js';

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-bench-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function conversation(id: string, categories: string[]): BenchConversation {
  return {
    id,
    dataset: 'longmemeval-s',
    turns: [],
    questions: categories.map((category, index) => ({
      id: `${id}:${index}`,
      category,
      question: 'q',
      answer: 'a',
      scoring: { kind: 'token-f1' },
    })),
  };
}

describe('stratifiedSample', () => {
  const data = [
    conversation('a', ['x', 'x', 'x', 'x', 'x', 'x']),
    conversation('b', ['y', 'y', 'z']),
  ];

  it('keeps every category, in proportion, the same on every run', () => {
    const first = stratifiedSample(data, 4, 1);
    const picked = first.flatMap((c) => c.questions.map((q) => q.category)).sort();
    expect(picked).toHaveLength(4);
    expect(new Set(picked)).toEqual(new Set(['x', 'y', 'z']));
    expect(stratifiedSample(data, 4, 1)).toEqual(first);
  });

  it('gives a category raised to one no share of the remainder', () => {
    const skewed = [
      conversation(
        'a',
        Array.from({ length: 64 }, () => 'x')
      ),
      conversation('b', [
        ...Array.from({ length: 26 }, () => 'y'),
        ...Array.from({ length: 10 }, () => 'z'),
      ]),
    ];
    const picked = stratifiedSample(skewed, 9, 1).flatMap((c) =>
      c.questions.map((q) => q.category)
    );
    expect(picked.filter((c) => c === 'x')).toHaveLength(6);
    expect(picked.filter((c) => c === 'y')).toHaveLength(2);
    expect(picked.filter((c) => c === 'z')).toHaveLength(1);
  });

  it('keeps everything without a size or with a larger one', () => {
    expect(stratifiedSample(data, undefined, 1)).toEqual(data);
    expect(stratifiedSample(data, 50, 1)).toEqual(data);
  });
});

describe('Budget', () => {
  it('prices long prompts five times and batches at half', () => {
    expect(callCost(50_000, 0)).toBeCloseTo(0.005);
    expect(callCost(200_000, 0)).toBeCloseTo(0.1);
    expect(callCost(1_000_000, 1_000_000, true)).toBeCloseTo(1.5);
  });

  it('prices a long answer from the runtime cost, its cache reads still priced as cache', () => {
    expect(answerCost(50_000, 0.004)).toBe(0.004);
    const cachedLong = 0.01 * 0.12 + 0.1 * 0.01;
    expect(answerCost(120_000, cachedLong)).toBeCloseTo(cachedLong * 5);
    expect(answerCost(120_000, cachedLong)).toBeLessThan(callCost(120_000, 0));
  });

  it('refuses work over the limit and keeps a ledger across runs', async () => {
    const path = join(tempDir(), 'ledger.json');
    const budget = new Budget(1, 'run-1', path);
    budget.charge('answers', 0.6);
    budget.charge('answers', 0.2);
    expect(() => budget.reserve(0.3)).toThrow(BudgetExceededError);
    await budget.save();
    const next = new Budget(1, 'run-2', path);
    expect(next.ledgerUsd).toBeCloseTo(0.8);
    expect(next.spentUsd).toBe(0);
    expect(budget.byStage()).toEqual({ answers: expect.closeTo(0.8) });
  });

  it('writes the ledger whole when charges come at once', async () => {
    const path = join(tempDir(), 'ledger.json');
    const budget = new Budget(5, 'run', path);
    for (let i = 0; i < 20; i++) budget.charge(`stage-${i % 4}`, 0.01);
    await Promise.all([budget.save(), budget.save(), budget.save()]);
    expect(new Budget(5, 'run', path).spentUsd).toBeCloseTo(0.2);
  });

  it('keeps what another run wrote to the ledger meanwhile', async () => {
    const path = join(tempDir(), 'ledger.json');
    const one = new Budget(5, 'one', path);
    const two = new Budget(5, 'two', path);
    one.charge('answers', 1);
    await one.save();
    two.charge('judge', 2);
    await two.save();
    expect(new Budget(5, 'three', path).ledgerUsd).toBeCloseTo(3);
  });

  it('loses no run when runs write the ledger at the same time', async () => {
    const path = join(tempDir(), 'ledger.json');
    const runs = Array.from({ length: 6 }, (_, i) => new Budget(5, `run-${i}`, path));
    for (let round = 0; round < 5; round++) {
      for (const run of runs) run.charge('answers', 0.01);
    }
    await Promise.all(runs.map((run) => run.save()));
    const ledger = new Budget(5, 'reader', path);
    expect(ledger.ledgerUsd).toBeCloseTo(0.3);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it('waits for a lock another run holds and takes one a crash left behind', async () => {
    const path = join(tempDir(), 'ledger.json');
    const lock = `${path}.lock`;
    const budget = new Budget(5, 'run', path);
    writeFileSync(lock, '');
    budget.charge('answers', 1);
    const saved = budget.save();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(existsSync(path)).toBe(false);

    const crashed = new Date(Date.now() - 31_000);
    utimesSync(lock, crashed, crashed);
    await saved;
    expect(new Budget(5, 'run', path).spentUsd).toBe(1);
    expect(existsSync(lock)).toBe(false);
  });

  it('finds a refusal the runtime wrapped as a cause', () => {
    const budget = new Budget(0, 'run', join(tempDir(), 'ledger.json'));
    const refusal = budget.refusal();
    const wrapped = new Error('Memory context (relevance) could not be loaded', {
      cause: refusal,
    });
    expect(budgetRefusal(wrapped)).toBe(refusal);
    expect(budgetRefusal(new Error('other'))).toBeUndefined();
    expect(refusal.ledger).toBe(budget.ledger);
  });
});

describe('Budget reservations', () => {
  it('holds work in flight against the limit until it is released', () => {
    const budget = new Budget(1, 'run', join(tempDir(), 'ledger.json'));
    const first = budget.reserve(0.6);
    expect(() => budget.reserve(0.6)).toThrow(BudgetExceededError);
    first();
    first();
    expect(() => budget.reserve(0.6)()).not.toThrow();
  });

  it('gives out the limit to the last cent', () => {
    const budget = new Budget(1, 'run', join(tempDir(), 'ledger.json'));
    budget.reserve(0.75);
    expect(budget.availableUsd).toBe(0.25);
    budget.reserve(0.25);
    expect(budget.availableUsd).toBe(0);
    expect(() => budget.reserve(0.01)).toThrow(BudgetExceededError);
  });

  it('starts a resumed run from what it already spent', async () => {
    const path = join(tempDir(), 'ledger.json');
    const before = new Budget(1, 'run', path);
    before.charge('answers', 0.7);
    await before.save();
    const resumed = new Budget(1, 'run', path);
    expect(resumed.spentUsd).toBeCloseTo(0.7);
    expect(() => resumed.reserve(0.5)).toThrow(BudgetExceededError);
  });
});

describe('CachedEmbeddingService', () => {
  it('pays for a text once, across instances', async () => {
    const inner: EmbeddingService = {
      model: 'm',
      dimensions: 2,
      embed: vi.fn(async () => [1, 0]),
      embedBatch: vi.fn(async (texts: string[]) => texts.map((text) => [text.length, 0.5])),
    };
    const path = join(tempDir(), 'vectors.sqlite');
    const first = new CachedEmbeddingService(inner, path);
    expect(await first.embedBatch(['ab', 'abc', 'ab'])).toEqual([
      [2, 0.5],
      [3, 0.5],
      [2, 0.5],
    ]);
    expect(inner.embedBatch).toHaveBeenCalledWith(['ab', 'abc']);
    first.close();

    const second = new CachedEmbeddingService(inner, path);
    expect(await second.embed('abc')).toEqual([3, 0.5]);
    expect(inner.embedBatch).toHaveBeenCalledTimes(1);
    expect(second.embeddedTokens).toBe(0);
    second.close();
  });
});

describe('RateLimitedEmbeddingService', () => {
  it('waits out a rate limit and gives up on other errors at once', async () => {
    let calls = 0;
    const flaky: EmbeddingService = {
      model: 'm',
      dimensions: 1,
      embed: async () => [1],
      embedBatch: async (texts) => {
        calls++;
        if (calls < 3) throw new Error('Google batch embedding failed: {"error": {"code": 429}}');
        return texts.map(() => [1]);
      },
    };
    const service = new RateLimitedEmbeddingService(flaky, [0, 0, 0]);
    expect(await service.embedBatch(['a'])).toEqual([[1]]);
    expect(calls).toBe(3);

    const broken: EmbeddingService = {
      ...flaky,
      embed: async () => {
        calls++;
        throw new Error('invalid argument');
      },
    };
    calls = 0;
    await expect(new RateLimitedEmbeddingService(broken, [0, 0]).embed('a')).rejects.toThrow(
      'invalid argument'
    );
    expect(calls).toBe(1);

    const limited: EmbeddingService = {
      ...flaky,
      embed: async () => {
        throw new Error('RESOURCE_EXHAUSTED');
      },
    };
    await expect(new RateLimitedEmbeddingService(limited, [0]).embed('a')).rejects.toThrow(
      'RESOURCE_EXHAUSTED'
    );
  });
});

describe('CachedEmbeddingService under concurrency', () => {
  it('sends a text once while concurrent calls wait for it', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const embedBatch = vi.fn(async (texts: string[]) => {
      await gate;
      return texts.map(() => [1, 2]);
    });
    const service = new CachedEmbeddingService(
      { model: 'm', dimensions: 2, embed: vi.fn(), embedBatch },
      join(tempDir(), 'vectors.sqlite')
    );
    const calls = Array.from({ length: 6 }, () => service.embedBatch(['same text']));
    finish();
    expect(await Promise.all(calls)).toEqual(Array.from({ length: 6 }, () => [[1, 2]]));
    expect(embedBatch).toHaveBeenCalledTimes(1);
    service.close();
  });

  it('asks before each request to the provider, and fails the call when refused', async () => {
    const embedBatch = vi.fn(async (texts: string[]) => texts.map(() => [1]));
    const seen: number[] = [];
    const service = new CachedEmbeddingService(
      { model: 'm', dimensions: 1, embed: vi.fn(), embedBatch },
      join(tempDir(), 'vectors.sqlite'),
      (tokens) => {
        seen.push(tokens);
        if (seen.length > 1) throw new Error('budget');
      }
    );
    await service.embedBatch(['first']);
    await expect(service.embedBatch(['second'])).rejects.toThrow('budget');
    expect(embedBatch).toHaveBeenCalledTimes(1);
    expect(seen.every((tokens) => tokens > 0)).toBe(true);
    service.close();
  });
});

describe('CachedEmbeddingService after a failure', () => {
  it('stores nothing of a short answer and asks for its texts again', async () => {
    const asked: string[][] = [];
    let short = true;
    const service = new CachedEmbeddingService(
      {
        model: 'm',
        dimensions: 1,
        embed: vi.fn(),
        embedBatch: async (texts: string[]) => {
          asked.push(texts);
          return texts.slice(short ? 1 : 0).map((text) => [text.length]);
        },
      },
      join(tempDir(), 'vectors.sqlite')
    );
    await expect(service.embedBatch(['a', 'bb'])).rejects.toThrow('1 vectors for 2 texts');
    expect(service.embeddedTokens).toBe(0);
    short = false;
    expect(await service.embedBatch(['a', 'bb'])).toEqual([[1], [2]]);
    expect(asked).toEqual([
      ['a', 'bb'],
      ['a', 'bb'],
    ]);
    service.close();
  });
});

describe('runner helpers', () => {
  it('gives the agent the dataset rules and the date, the question stays alone', () => {
    const question = {
      id: 'q',
      category: 'c',
      question: 'When?',
      answer: 'a',
      askedOn: '2023/06/01',
      scoring: { kind: 'token-f1' as const },
    };
    expect(
      answerInstructions(
        {
          id: 'c',
          dataset: 'mab-conflict',
          turns: [],
          questions: [question],
          protocol: 'Newer wins.',
        },
        question
      )
    ).toBe(`${ANSWER_INSTRUCTIONS}\n\nNewer wins.\n\nToday is 2023/06/01.`);
  });

  it('measures how much evidence reached the model', () => {
    expect(
      evidenceRecall(
        ['I bought 3 bikes.', 'I sold one.'],
        [
          { role: 'user', content: '[date]\nI bought 3 bikes.' },
          { role: 'assistant', content: 'ok' },
        ]
      )
    ).toBe(0.5);
  });

  it('stops starting work after a failure and throws the first error', async () => {
    const started: number[] = [];
    await expect(
      mapConcurrent([1, 2, 3, 4, 5], 1, async (item) => {
        started.push(item);
        if (item === 2) throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(started).toEqual([1, 2]);
  });
});

describe('report', () => {
  const score = (strategy: string, category: string, value: number): BenchScore => ({
    dataset: 'longmemeval-s',
    conversationId: 'c',
    questionId: `${strategy}${category}${value}`,
    category,
    strategy,
    output: 'x',
    inputTokens: 100,
    outputTokens: 10,
    cachedInputTokens: 50,
    costUsd: 0.001,
    durationMs: 1000,
    contextMs: 100,
    contextMessages: 3,
    contextTokens: 90,
    evidenceRecall: 1,
    score: value,
    judgeCostUsd: 0.0001,
  });

  it('summarizes by strategy and category and renders Markdown', () => {
    const rows = summarize([
      score('recent', 'a', 1),
      score('recent', 'b', 0),
      score('relevant', 'a', 1),
    ]);
    const recent = rows.find((r) => r.strategy === 'recent' && r.category === undefined);
    expect(recent).toMatchObject({
      questions: 2,
      accuracy: 0.5,
      cacheHitRate: 0.5,
      evidenceRecall: 1,
    });
    expect(markdownReport(rows)).toContain('| longmemeval-s | recent | 2 | 50.0%');
  });

  it('counts answers still waiting for the judge in their own rows', () => {
    const { score: _score, judgeCostUsd: _cost, ...waiting } = score('relevant', 'b', 0);
    const rows = summarize([score('relevant', 'a', 1)], [waiting]);
    const overall = rows.find((r) => r.strategy === 'relevant' && r.category === undefined);
    const b = rows.find((r) => r.strategy === 'relevant' && r.category === 'b');
    expect(overall).toMatchObject({ questions: 1, unjudged: 1, accuracy: 1 });
    expect(b).toMatchObject({ questions: 0, unjudged: 1 });
    const markdown = markdownReport(rows);
    expect(markdown).toContain('| longmemeval-s | relevant | 1 (1 unjudged) | 100.0%');
    expect(markdown).toContain('| b | n/a (n=0, 1 unjudged) |');
  });

  it('bootstraps an interval around the mean, wider when questions share a conversation', () => {
    const values = [0, 0, 0, 0, 1, 1, 1, 1];
    const [low, high] = bootstrapInterval(values);
    expect(low).toBeLessThan(0.5);
    expect(high).toBeGreaterThan(0.5);
    const [clusterLow, clusterHigh] = bootstrapInterval(values, [
      'a',
      'a',
      'a',
      'a',
      'b',
      'b',
      'b',
      'b',
    ]);
    expect([clusterLow, clusterHigh]).toEqual([0, 1]);
    expect(clusterHigh - clusterLow).toBeGreaterThan(high - low);
    expect(bootstrapInterval([1, 1], ['a', 'a'])).toEqual([1, 1]);
  });

  it('compares a strategy with recent on the same questions', () => {
    const rows = summarize([
      { ...score('recent', 'a', 0), questionId: 'q1' },
      { ...score('recent', 'a', 1), questionId: 'q2' },
      { ...score('hybrid', 'a', 1), questionId: 'q1' },
      { ...score('hybrid', 'a', 1), questionId: 'q2' },
    ]);
    const hybrid = rows.find((r) => r.strategy === 'hybrid' && r.category === undefined);
    expect(hybrid?.vsRecent).toMatchObject({ delta: 0.5, questions: 2 });
    expect(
      rows.find((r) => r.strategy === 'recent' && r.category === undefined)?.vsRecent
    ).toBeUndefined();
  });
});

describe('consistency suite', () => {
  it('passes on every strategy', { timeout: 30_000 }, async () => {
    const checks = await runConsistencySuite();
    expect(checks.length).toBe(36);
    expect(checks.filter((c) => !c.passed)).toEqual([]);
  });
});

describe('JudgeStore', () => {
  it('keeps replies and open batches for the next run', () => {
    const dir = tempDir();
    const store = new JudgeStore(join(dir, 'replies.jsonl'), join(dir, 'batches.json'));
    store.record('q1', { text: 'yes', costUsd: 0.001 });
    store.addBatch({ id: 'b1', requests: { j0: 'q2' }, done: false });
    store.addBatch({ id: 'b2', requests: { j0: 'q3' }, done: false });
    store.closeBatch('b2');

    const next = new JudgeStore(join(dir, 'replies.jsonl'), join(dir, 'batches.json'));
    expect(next.replies.get('q1')).toEqual({ text: 'yes', costUsd: 0.001 });
    expect(next.openBatches.map((batch) => batch.id)).toEqual(['b1']);
  });
});
