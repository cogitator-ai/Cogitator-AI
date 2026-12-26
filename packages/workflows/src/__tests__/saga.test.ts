import { mkdtempSync, rmSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  estimateRetryDuration,
  executeWithRetry,
  withRetry,
  type RetryOptions,
  createCircuitBreaker,
  CircuitBreakerOpenError,
  type CircuitBreakerEvent,
  createCompensationManager,
  compensationBuilder,
  type BaseDLQ,
  type BaseIdempotencyStore,
  createInMemoryDLQ,
  createDLQEntry,
  createFileDLQ,
  createFileIdempotencyStore,
  createInMemoryIdempotencyStore,
  generateIdempotencyKey,
  idempotent,
  PostgresDLQ,
} from '../saga/index';
import { computeRetryDelay } from '../saga/retry';

const NOW = Date.parse('2026-01-01T00:00:00Z');

const directories: string[] = [];
function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cogitator-saga-'));
  directories.push(directory);
  return directory;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe('retry', () => {
  const steady = { jitter: 0, isRetryable: () => true };
  const failing = (times: number) => {
    let calls = 0;
    return vi.fn(async (attempt: number) => {
      if (calls++ < times) throw new Error(`attempt ${attempt} failed`);
      return 'done';
    });
  };
  const settle = async <T>(running: Promise<T>) => {
    running.catch(() => undefined);
    await vi.runAllTimersAsync();
    return running;
  };

  it.each<[string, RetryOptions, number[]]>([
    ['constant', { backoff: 'constant', initialDelay: 10 }, [10, 10, 10]],
    ['linear', { backoff: 'linear', initialDelay: 10 }, [10, 20, 30]],
    ['exponential', { backoff: 'exponential', initialDelay: 10, multiplier: 3 }, [10, 30, 90]],
    ['capped', { initialDelay: 10, maxDelay: 15 }, [10, 15, 15]],
    ['default', {}, [1000, 2000, 4000]],
  ])('waits %s delays between the attempts, then gives up', async (_name, options, delays) => {
    const fn = failing(9);
    const result = await settle(executeWithRetry(fn, { ...steady, ...options }));

    const total = delays.reduce((a, b) => a + b, 0);
    expect(result).toMatchObject({
      success: false,
      attempts: 4,
      delays,
      totalDuration: total,
      error: { message: 'attempt 4 failed' },
    });
    expect(fn).toHaveBeenCalledTimes(4);
    expect(estimateRetryDuration(options)).toBe(total);
  });

  it('spreads the delay by the jitter, both ways', () => {
    const random = vi.spyOn(Math, 'random');
    const delays = [0, 0.5, 1].map((value) => {
      random.mockReturnValueOnce(value);
      return computeRetryDelay(1, { initialDelay: 1000, jitter: 0.2 });
    });
    expect(delays).toEqual([800, 1000, 1200]);
  });

  it('waits with the jitter it was given between its attempts', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const options = { maxRetries: 1, initialDelay: 1000, jitter: 0.5, isRetryable: () => true };
    const result = await settle(executeWithRetry(failing(1), options));
    expect(result.delays).toEqual([1500]);
  });

  it('stops at the first success and tells its hooks', async () => {
    const heard: string[] = [];
    const result = await settle(
      executeWithRetry(failing(2), {
        ...steady,
        initialDelay: 10,
        onAttempt: (info) => heard.push(`try ${info.attempt}/${info.maxAttempts}`),
        onRetry: (info) => heard.push(`retry in ${info.delay}: ${info.error?.message}`),
        onSuccess: (value) => heard.push(value),
      })
    );

    expect(result).toMatchObject({ success: true, result: 'done', attempts: 3 });
    expect(heard).toEqual([
      'try 1/4',
      'retry in 10: attempt 1 failed',
      'try 2/4',
      'retry in 20: attempt 2 failed',
      'try 3/4',
      'done',
    ]);
  });

  it.each<[string, Error, boolean]>([
    ['a reset connection', Object.assign(new Error('x'), { code: 'ECONNRESET' }), true],
    ['a 503', Object.assign(new Error('x'), { statusCode: 503 }), true],
    ['a rate limit', new Error('Rate limit reached'), true],
    ['a timeout', new Error('Request timeout'), true],
    ['a 400', Object.assign(new Error('bad'), { statusCode: 400 }), false],
    ['a bug', new TypeError('x is not a function'), false],
  ])('by default tries again after %s: %#', async (_name, error, again) => {
    const fn = vi.fn().mockRejectedValue(error);
    const onFailure = vi.fn();
    const result = await settle(executeWithRetry(fn, { maxRetries: 1, onFailure }));

    expect(fn).toHaveBeenCalledTimes(again ? 2 : 1);
    expect(result).toMatchObject({ success: false, error });
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('ends the wait and does not try again once aborted', async () => {
    const controller = new AbortController();
    const fn = failing(9);
    const running = executeWithRetry(fn, {
      ...steady,
      initialDelay: 60_000,
      abortSignal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(5);
    controller.abort();

    expect(await running).toMatchObject({
      success: false,
      attempts: 1,
      totalDuration: 5,
      error: { message: 'Retry aborted' },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('withRetry returns the result of the function or throws its last error', async () => {
    const add = vi.fn(async (a: number, b: number) => {
      if (add.mock.calls.length < 2) throw new Error('not yet');
      return a + b;
    });
    expect(await settle(withRetry(add, steady)(1, 2))).toBe(3);
    await expect(settle(withRetry(failing(9), steady)(1))).rejects.toThrow('failed');
  });
});

describe('circuit breaker', () => {
  const config = { threshold: 2, resetTimeout: 100, successThreshold: 2 };
  const fail = () => Promise.reject(new Error('down'));
  const ok = async () => 'ok';
  const breaking = (overrides = {}) => {
    const breaker = createCircuitBreaker({ ...config, ...overrides });
    const failNode = async (times: number, node = 'n') => {
      for (let i = 0; i < times; i++) {
        await expect(breaker.execute(node, fail)).rejects.toThrow('down');
      }
    };
    return { breaker, failNode };
  };

  it('opens after enough failures in a row, for that node only', async () => {
    const { breaker, failNode } = breaking();
    await failNode(1);
    await breaker.execute('n', ok);
    await failNode(1);
    expect(breaker.getState('n')).toBe('closed');
    await failNode(1);
    expect(breaker.getState('n')).toBe('open');

    const fn = vi.fn(ok);
    const refused = breaker.execute('n', fn);
    await expect(refused).rejects.toBeInstanceOf(CircuitBreakerOpenError);
    await expect(refused).rejects.toMatchObject({ nodeId: 'n', state: 'open', failures: 2 });
    expect(fn).not.toHaveBeenCalled();
    expect(await breaker.execute('other', ok)).toBe('ok');
  });

  it('lets calls through again after its reset time and closes once they succeed', async () => {
    const { breaker, failNode } = breaking();
    await failNode(2);
    vi.advanceTimersByTime(99);
    expect(breaker.canExecute('n')).toBe(false);
    expect(breaker.getStats('n')).toMatchObject({ timeInState: 99, timeUntilReset: 1 });

    vi.advanceTimersByTime(1);
    await breaker.execute('n', ok);
    expect(breaker.getState('n')).toBe('half-open');
    await breaker.execute('n', ok);
    expect(breaker.getState('n')).toBe('closed');
    await failNode(1);
    expect(breaker.getState('n')).toBe('closed');
    expect(breaker.getStats('n')).toMatchObject({ totalFailures: 3, totalSuccesses: 2 });
  });

  it('opens again at the first failure while it is half open', async () => {
    const { breaker, failNode } = breaking();
    await failNode(2);
    vi.advanceTimersByTime(100);
    await breaker.execute('n', ok);
    await failNode(1);

    expect(breaker.getState('n')).toBe('open');
    vi.advanceTimersByTime(99);
    expect(breaker.canExecute('n')).toBe(false);
  });

  it('lets no more than halfOpenMax calls test the node at once', async () => {
    const { breaker, failNode } = breaking({ halfOpenMax: 2 });
    await failNode(2);
    vi.advanceTimersByTime(100);
    expect([1, 2, 3].map(() => breaker.canExecute('n'))).toEqual([true, true, false]);
  });

  it('closes also when it tests the node with fewer calls at once than it needs to succeed', async () => {
    const { breaker, failNode } = breaking({ halfOpenMax: 1, successThreshold: 3 });
    await failNode(2);
    vi.advanceTimersByTime(100);

    for (let i = 0; i < 3; i++) {
      expect(breaker.getState('n')).not.toBe('closed');
      await breaker.execute('n', ok);
    }
    expect(breaker.getState('n')).toBe('closed');
  });

  it('tells its listeners what happens, until they unsubscribe', async () => {
    const changes: string[] = [];
    const events: CircuitBreakerEvent['type'][] = [];
    const { breaker, failNode } = breaking({
      onStateChange: (from: string, to: string, node: string) =>
        changes.push(`${node}: ${from} > ${to}`),
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    breaker.onEvent(() => {
      throw new Error('listener down');
    });
    const unsubscribe = breaker.onEvent((event) => events.push(event.type));
    await failNode(2);
    await expect(breaker.execute('n', ok)).rejects.toThrow();
    unsubscribe();
    breaker.reset('n');

    expect(events).toEqual(['failure', 'failure', 'state_change', 'rejected']);
    expect(changes).toEqual(['n: closed > open', 'n: open > closed']);
    expect(await breaker.execute('n', ok)).toBe('ok');
  });

  it('never stops a call when it is turned off', async () => {
    const { breaker, failNode } = breaking({ enabled: false });
    await failNode(5);
    expect(await breaker.execute('n', ok)).toBe('ok');
  });
});

describe('compensation', () => {
  const failure = new Error('payment failed');

  /** Runs `a`, `b`, `c` and `d`, each compensated by noting its name. */
  const saga = (options: Record<string, object> = {}) => {
    const undone: string[] = [];
    const builder = compensationBuilder<object>();
    for (const node of ['a', 'b', 'c', 'd']) {
      builder.addStep(node, async (_state, result) => void undone.push(String(result)), {
        ...options[node],
      });
    }
    const manager = builder.build();
    for (const node of ['a', 'b', 'c', 'd']) manager.markCompleted(node, node);
    return { manager, undone };
  };

  it('undoes what completed with its result, last first, but not the node that failed', async () => {
    const { manager, undone } = saga();
    manager.registerCompensation('never ran', async () => void undone.push('never ran'));
    const report = await manager.compensate({}, 'd', failure);

    expect(undone).toEqual(['c', 'b', 'a']);
    expect(report).toMatchObject({
      triggeredBy: { nodeId: 'd', error: failure },
      allSuccessful: true,
      partialFailures: [],
    });
    expect(report.compensated.map((r) => r.nodeId)).toEqual(['c', 'b', 'a']);
  });

  it('runs forward steps after the reverse ones, in the order they completed', async () => {
    const { manager, undone } = saga({ a: { order: 'forward' }, c: { order: 'forward' } });
    await manager.compensate({}, 'x', failure);
    expect(undone).toEqual(['d', 'b', 'a', 'c']);
  });

  it('runs parallel neighbours at once, between the steps around them', async () => {
    const log: string[] = [];
    const manager = createCompensationManager<object>();
    for (const node of ['a', 'b', 'c', 'd']) {
      const run = async () => {
        log.push(`${node} starts`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        log.push(`${node} ends`);
      };
      manager.registerCompensation(node, run, {
        order: node === 'b' || node === 'c' ? 'parallel' : 'reverse',
      });
      manager.markCompleted(node, node);
    }
    const running = manager.compensate({}, 'x', failure);
    await vi.runAllTimersAsync();
    await running;

    expect(log).toEqual([
      'd starts',
      'd ends',
      'c starts',
      'b starts',
      'c ends',
      'b ends',
      'a starts',
      'a ends',
    ]);
  });

  it('skips a step whose condition does not hold and reports it', async () => {
    const undone: string[] = [];
    const seen: unknown[] = [];
    const manager = compensationBuilder<{ paid: boolean }>()
      .addConditionalStep(
        'charge',
        async () => void undone.push('charge'),
        (state, error) => {
          seen.push(error);
          return state.paid;
        }
      )
      .build();
    manager.markCompleted('charge', 1);
    const started = vi.fn();
    const report = await manager.compensate({ paid: false }, 'x', failure, {
      onStepStart: started,
    });

    expect(undone).toEqual([]);
    expect(seen).toEqual([failure]);
    expect(started).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      allSuccessful: true,
      compensated: [{ nodeId: 'charge', skipped: true, skipReason: 'Condition not met' }],
    });
    await manager.compensate({ paid: true }, 'x', failure);
    expect(undone).toEqual(['charge']);
  });

  it('goes on past a step that fails or hangs and names it in the report', async () => {
    const { manager, undone } = saga();
    manager.registerCompensation('c', () => Promise.reject(new Error('refund refused')));
    manager.registerCompensation('b', () => new Promise(() => undefined), { timeout: 50 });
    const finished: [string, boolean][] = [];
    const running = manager.compensate({}, 'd', failure, {
      onStepComplete: (result) => finished.push([result.nodeId, result.success]),
    });
    await vi.runAllTimersAsync();
    const report = await running;

    expect(undone).toEqual(['a']);
    expect(report).toMatchObject({ allSuccessful: false, partialFailures: ['c', 'b'] });
    expect(report.compensated.map((r) => r.error?.message)).toEqual([
      'refund refused',
      'Compensation timeout',
      undefined,
    ]);
    expect(finished).toEqual([
      ['c', false],
      ['b', false],
      ['a', true],
    ]);
  });

  it('tries a step again as often as it allows', async () => {
    const attempts: number[] = [];
    const manager = createCompensationManager<object>();
    const flaky = async () => {
      attempts.push(Date.now() - NOW);
      if (attempts.length < 3) throw new Error('not yet');
    };
    manager.registerCompensation('a', flaky, { retries: 2 });
    manager.markCompleted('a', 1);
    const running = manager.compensate({}, 'x', failure);
    await vi.runAllTimersAsync();

    const report = await running;
    expect(report.allSuccessful).toBe(true);
    expect(report.compensated).toMatchObject([{ nodeId: 'a', success: true, error: undefined }]);
    expect(attempts).toEqual([0, 100, 300]);
  });

  it('forgets a node that is cleared and everything on reset', async () => {
    const { manager, undone } = saga();
    manager.clearCompleted('b');
    await manager.compensate({}, 'x', failure);
    expect(undone).toEqual(['d', 'c', 'a']);

    manager.reset();
    expect((await manager.compensate({}, 'x', failure)).compensated).toEqual([]);
  });
});

const deadLetter = (overrides: Partial<Parameters<BaseDLQ['add']>[0]> = {}) => ({
  ...createDLQEntry('charge', 'wf-1', 'orders', { total: 5 }, new TypeError('declined'), {
    input: { card: 'x' },
    attempts: 2,
    maxAttempts: 3,
    tags: ['eu', 'vip'],
    metadata: { by: 'cron' },
  }),
  ...overrides,
});

const DAY = 24 * 60 * 60_000;

describe.each<[string, (options?: { defaultTTL?: number }) => BaseDLQ]>([
  ['InMemoryDLQ', (options) => createInMemoryDLQ(options)],
  ['FileDLQ', (options) => createFileDLQ(join(temporaryDirectory(), 'new'), options)],
])('%s', (_name, create) => {
  it('keeps what is needed to run the node again', async () => {
    const queue = create();
    const id = await queue.add(deadLetter());

    expect(await queue.get(id)).toEqual({
      id,
      nodeId: 'charge',
      workflowId: 'wf-1',
      workflowName: 'orders',
      state: { total: 5 },
      input: { card: 'x' },
      error: { name: 'TypeError', message: 'declined', stack: expect.any(String) },
      attempts: 2,
      maxAttempts: 3,
      lastAttempt: NOW,
      createdAt: NOW,
      expiresAt: NOW + 7 * DAY,
      tags: ['eu', 'vip'],
      metadata: { by: 'cron' },
    });
  });

  it('lists newest first, filtered and paged', async () => {
    const queue = create();
    const names = new Map<string, string>();
    const add = async (name: string, overrides: Parameters<typeof deadLetter>[0]) => {
      names.set(await queue.add(deadLetter(overrides)), name);
      vi.advanceTimersByTime(1000);
    };
    await add('a', { workflowId: 'wf-2', attempts: 1 });
    await add('b', { workflowName: 'billing', attempts: 3 });
    await add('c', { nodeId: 'ship', tags: ['eu'] });
    const list = async (filters: Parameters<BaseDLQ['list']>[0]) =>
      (await queue.list(filters)).map((entry) => names.get(entry.id)).join('');

    expect(await list({})).toBe('cba');
    expect(await list({ workflowId: 'wf-2' })).toBe('a');
    expect(await list({ workflowName: 'billing' })).toBe('b');
    expect(await list({ nodeId: 'ship' })).toBe('c');
    expect(await list({ minAttempts: 2 })).toBe('cb');
    expect(await list({ maxAttempts: 2 })).toBe('ca');
    expect(await list({ createdAfter: NOW + 1000 })).toBe('cb');
    expect(await list({ createdBefore: NOW + 1000 })).toBe('ba');
    expect(await list({ tags: ['eu', 'vip'] })).toBe('ba');
    expect(await list({ offset: 1, limit: 1 })).toBe('b');
    expect(await queue.count({ minAttempts: 2 })).toBe(2);
  });

  it('records a retry and removes an entry once', async () => {
    const queue = create();
    const id = await queue.add(deadLetter());
    vi.advanceTimersByTime(1000);

    expect(await queue.retry(id)).toBe(true);
    expect(await queue.get(id)).toMatchObject({ attempts: 3, lastAttempt: NOW + 1000 });
    expect([await queue.remove(id), await queue.remove(id)]).toEqual([true, false]);
    expect(await queue.get(id)).toBeNull();
    expect(await queue.retry(id)).toBe(false);

    await queue.add(deadLetter());
    await queue.clear();
    expect(await queue.count()).toBe(0);
  });

  it('forgets an entry once it expires', async () => {
    const queue = create({ defaultTTL: 1000 });
    const id = await queue.add(deadLetter());
    vi.advanceTimersByTime(1000);
    expect(await queue.count()).toBe(1);
    vi.advanceTimersByTime(1);

    expect(await queue.list()).toEqual([]);
    expect(await queue.get(id)).toBeNull();
  });
});

it('InMemoryDLQ drops the oldest entry when it is full', async () => {
  const queue = createInMemoryDLQ({ maxSize: 2 });
  const [first, second, third] = [
    await queue.add(deadLetter()),
    await queue.add(deadLetter()),
    await queue.add(deadLetter()),
  ];
  expect(await queue.get(first)).toBeNull();
  expect(await queue.count()).toBe(2);
  expect((await queue.get(second))?.id).toBe(second);
  expect((await queue.get(third))?.id).toBe(third);
});

it('FileDLQ is read by another process, which passes over a broken file', async () => {
  const directory = temporaryDirectory();
  const id = await createFileDLQ(directory).add(deadLetter());
  await writeFile(join(directory, 'dlq_torn.json'), '{"id":');

  expect((await createFileDLQ(directory).list()).map((entry) => entry.id)).toEqual([id]);
  const stored: unknown = JSON.parse(await readFile(join(directory, `${id}.json`), 'utf8'));
  expect(stored).toMatchObject({ id, nodeId: 'charge', state: { total: 5 } });
});

describe('PostgresDLQ', () => {
  const postgres = (rows: Record<string, unknown>[] = []) => {
    const statements: { sql: string; values: unknown[] }[] = [];
    return {
      statements,
      client: {
        query: async (text: string, values: unknown[] = []) => {
          const sql = text.replace(/\s+/g, ' ').trim();
          if (!sql.startsWith('CREATE')) statements.push({ sql, values });
          return { rows };
        },
      },
    };
  };

  it('stores the entry whole, with the columns filters use', async () => {
    const { client, statements } = postgres();
    const id = await new PostgresDLQ({ client, table: 'app.dead', defaultTTL: DAY }).add(
      deadLetter()
    );

    const [{ sql, values }] = statements;
    expect(sql).toBe(
      'INSERT INTO app.dead (id, workflow_id, workflow_name, node_id, attempts, created_at, expires_at, tags, data) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)'
    );
    expect(values.slice(0, 8)).toEqual([
      id,
      'wf-1',
      'orders',
      'charge',
      2,
      NOW,
      NOW + DAY,
      ['eu', 'vip'],
    ]);
    expect(JSON.parse(String(values[8]))).toMatchObject({ id, state: { total: 5 } });
  });

  it('turns every filter and the page into parameterised SQL without expired entries', async () => {
    const { client, statements } = postgres([{ data: deadLetter({ id: 'x' }), n: 1 }]);
    const queue = new PostgresDLQ({ client });
    const filters = {
      workflowId: 'wf',
      workflowName: 'orders',
      nodeId: 'n',
      minAttempts: 1,
      maxAttempts: 5,
      createdAfter: 10,
      createdBefore: 20,
      tags: ['eu'],
    };
    expect((await queue.list({ ...filters, limit: 0, offset: 7 })).map((e) => e.id)).toEqual(['x']);
    expect(await queue.count(filters)).toBe(1);

    const where =
      'WHERE (expires_at IS NULL OR expires_at > $1) AND workflow_id = $2 AND workflow_name = $3 ' +
      'AND node_id = $4 AND attempts >= $5 AND attempts <= $6 AND created_at >= $7 ' +
      'AND created_at <= $8 AND tags @> $9::text[]';
    const values = [NOW, 'wf', 'orders', 'n', 1, 5, 10, 20, ['eu']];
    expect(statements).toEqual([
      {
        sql: `SELECT data FROM cogitator_workflow_dead_letters ${where} ORDER BY created_at DESC, id LIMIT $10 OFFSET $11`,
        values: [...values, 0, 7],
      },
      { sql: `SELECT count(*)::int AS n FROM cogitator_workflow_dead_letters ${where}`, values },
    ]);
  });

  it('says whether it found the entry to retry or remove', async () => {
    const found = new PostgresDLQ(postgres([{ id: 'x', data: deadLetter({ id: 'x' }) }]));
    const missing = new PostgresDLQ(postgres());

    expect([await found.retry('x'), await found.remove('x')]).toEqual([true, true]);
    expect([await missing.retry('x'), await missing.remove('x')]).toEqual([false, false]);
    expect((await found.get('x'))?.nodeId).toBe('charge');
    expect(await missing.get('x')).toBeNull();
    expect([await found.cleanupExpired(), await missing.cleanupExpired()]).toEqual([1, 0]);
  });

  it('tries to create its table again after a failure and refuses odd table names', async () => {
    const { client } = postgres();
    const query = vi.fn(client.query).mockRejectedValueOnce(new Error('connection reset'));
    const queue = new PostgresDLQ({ client: { query } });
    await expect(queue.count()).rejects.toThrow('connection reset');
    expect(await queue.count()).toBe(0);
    expect(() => new PostgresDLQ({ client, table: 'x; DROP TABLE y' })).toThrow(
      'Invalid dead letter table name'
    );
  });
});

describe('generateIdempotencyKey', () => {
  it('is the same for the same input in any key order, and differs otherwise', () => {
    const key = generateIdempotencyKey('wf', 'node', { a: 1, b: { c: [1, 2], d: null } });
    expect(generateIdempotencyKey('wf', 'node', { b: { d: null, c: [1, 2] }, a: 1 })).toBe(key);
    expect(key).toMatch(/^[0-9a-f]{32}$/);

    const others = [
      generateIdempotencyKey('wf', 'node', { a: 1, b: { c: [2, 1], d: null } }),
      generateIdempotencyKey('wf', 'node', { a: '1', b: { c: [1, 2], d: null } }),
      generateIdempotencyKey('wf', 'other', { a: 1, b: { c: [1, 2], d: null } }),
      generateIdempotencyKey('other', 'node', { a: 1, b: { c: [1, 2], d: null } }),
      generateIdempotencyKey('wf', 'node'),
    ];
    expect(new Set([key, ...others]).size).toBe(6);
  });
});

describe.each<[string, (options?: { ttl?: number }) => BaseIdempotencyStore]>([
  ['InMemoryIdempotencyStore', (options) => createInMemoryIdempotencyStore(options)],
  ['FileIdempotencyStore', (options) => createFileIdempotencyStore(temporaryDirectory(), options)],
])('idempotent with %s', (_name, create) => {
  it('runs an operation once per key and gives its result to every caller', async () => {
    const store = create();
    let calls = 0;
    const charge = async () => {
      await Promise.resolve();
      return { charge: ++calls };
    };

    const together = await Promise.all([1, 2, 3].map(() => idempotent(store, 'key-a', charge)));
    expect(together).toEqual([{ charge: 1 }, { charge: 1 }, { charge: 1 }]);
    expect(await idempotent(store, 'key-a', charge)).toEqual({ charge: 1 });
    expect(await idempotent(store, 'key-b', charge)).toEqual({ charge: 2 });
  });

  it('runs an operation once when the store is slow to say it has none', async () => {
    vi.useRealTimers();
    const store = create();
    const check = store.check.bind(store);
    let looks = 0;
    vi.spyOn(store, 'check').mockImplementation(async (key) => {
      const found = await check(key);
      if (looks++ > 0) await new Promise((resolve) => setTimeout(resolve, 50));
      return found;
    });
    const charge = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return 'charged';
    });

    const calls = [1, 2].map(() => idempotent(store, 'key', charge));
    expect(await Promise.all(calls)).toEqual(['charged', 'charged']);
    expect(charge).toHaveBeenCalledTimes(1);
  });

  it('gives the caller the outcome that could not be stored, and records no failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = create();
    vi.spyOn(store, 'store').mockRejectedValue(new Error('disk full'));

    expect(await idempotent(store, 'paid', async () => 'charged')).toBe('charged');
    expect(await store.get('paid')).toBeNull();
    await expect(
      idempotent(store, 'refused', () => Promise.reject(new Error('declined')))
    ).rejects.toThrow('declined');
  });

  it('keeps the same key of two stores apart', async () => {
    const [one, two] = [create(), create()];
    const results = await Promise.all([
      idempotent(one, 'key', async () => 'one'),
      idempotent(two, 'key', async () => 'two'),
    ]);
    expect(results).toEqual(['one', 'two']);
  });

  it('gives a repeated call the error of the first one', async () => {
    const store = create();
    const fail = vi.fn().mockRejectedValue(new TypeError('declined'));
    for (let i = 0; i < 2; i++) {
      await expect(idempotent(store, 'key', fail)).rejects.toMatchObject({
        name: 'TypeError',
        message: 'declined',
      });
    }
    expect(fail).toHaveBeenCalledTimes(1);
    expect((await store.get('key'))?.status).toBe('failed');
  });

  it('forgets a key after its ttl, when it is deleted or when all are cleared', async () => {
    const store = create({ ttl: 50 });
    await store.store('key', 'x');
    vi.advanceTimersByTime(50);
    expect((await store.check('key')).isDuplicate).toBe(true);
    vi.advanceTimersByTime(1);
    expect((await store.check('key')).isDuplicate).toBe(false);

    await store.store('one', 1);
    await store.store('two', 2);
    expect(await store.delete('one')).toBe(true);
    expect(await store.get('one')).toBeNull();
    await store.clear();
    expect(await store.get('two')).toBeNull();
  });
});

it('FileIdempotencyStore leaves a record another process finds', async () => {
  const directory = temporaryDirectory();
  await createFileIdempotencyStore(directory).store('abcdef', { ok: true });

  expect(await readdir(join(directory, 'ab'))).toEqual(['abcdef.json']);
  expect(await createFileIdempotencyStore(directory).check('abcdef')).toMatchObject({
    isDuplicate: true,
    record: { key: 'abcdef', result: { ok: true }, status: 'completed', expiresAt: NOW + DAY },
  });
});
