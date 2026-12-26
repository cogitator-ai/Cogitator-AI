import { createHmac } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type {
  CronTriggerConfig,
  TriggerContext,
  WebhookTriggerConfig,
  WorkflowTrigger,
} from '@cogitator-ai/types';
import {
  TokenBucket,
  RateLimiter,
  SlidingWindowRateLimiter,
  CronTriggerExecutor,
  validateCronTriggerConfig,
  WebhookTriggerExecutor,
  validateWebhookTriggerConfig,
  type DefaultTriggerManager,
  createTriggerManager,
  InMemoryTriggerStore,
  cronTrigger,
  webhookTrigger,
  eventTrigger,
  type WebhookRequest,
} from '../triggers/index';

type Fire = (trigger: WorkflowTrigger, context: TriggerContext) => Promise<string>;

const firing = () => vi.fn<Fire>().mockResolvedValue('run-123');

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-01-01T00:00:30Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('TokenBucket', () => {
  it('counts down to an empty bucket and says when the next request fits', () => {
    const bucket = new TokenBucket({ capacity: 2, window: 1000 });

    expect(bucket.consume()).toMatchObject({ allowed: true, remaining: 1 });
    expect(bucket.consume()).toEqual({
      allowed: true,
      remaining: 0,
      resetAt: Date.now() + 1000,
    });
    expect(bucket.consume()).toEqual({
      allowed: false,
      remaining: 0,
      resetAt: Date.now() + 1000,
      retryAfter: 500,
    });

    vi.advanceTimersByTime(499);
    expect(bucket.consume().allowed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(bucket.consume().allowed).toBe(true);
  });

  it('never refills past its capacity', () => {
    const bucket = new TokenBucket({ capacity: 2, window: 1000 });
    vi.advanceTimersByTime(60_000);
    expect(bucket.consume().remaining).toBe(1);
  });

  it('refuses more than the burst limit at once, whatever is left', () => {
    const bucket = new TokenBucket({ capacity: 10, window: 1000, burstLimit: 3 });
    expect(bucket.consume(4)).toMatchObject({ allowed: false, remaining: 10 });
    expect(bucket.consume(3)).toMatchObject({ allowed: true, remaining: 7 });
  });

  it('checks without taking a token', () => {
    const bucket = new TokenBucket({ capacity: 1, window: 1000 });
    expect(bucket.check().allowed).toBe(true);
    expect(bucket.consume().allowed).toBe(true);
    expect(bucket.check()).toMatchObject({ allowed: false, retryAfter: 1000 });
  });
});

describe('RateLimiter', () => {
  it('keeps a bucket for each key, and refills one on reset', () => {
    const limiter = new RateLimiter({ capacity: 1, window: 1000 });
    limiter.consume('a');

    expect(limiter.consume('a').allowed).toBe(false);
    expect(limiter.consume('b').allowed).toBe(true);

    limiter.reset('a');
    expect(limiter.consume('a').allowed).toBe(true);
    limiter.dispose();
  });

  it('forgets the keys that are back at full capacity, and only those', () => {
    const limiter = new RateLimiter({ capacity: 2, window: 10_000 }, 1000);
    limiter.consume('idle');
    vi.advanceTimersByTime(4500);
    limiter.consume('busy');
    vi.advanceTimersByTime(1500);

    expect(limiter.getKeys()).toEqual(['busy']);
    limiter.dispose();
  });
});

describe('SlidingWindowRateLimiter', () => {
  it('lets a request in again once the oldest one leaves the window', () => {
    const limiter = new SlidingWindowRateLimiter(2, 100);
    limiter.consume('key');
    vi.advanceTimersByTime(40);
    expect(limiter.consume('key')).toMatchObject({ allowed: true, remaining: 0 });

    expect(limiter.consume('key')).toMatchObject({ allowed: false, retryAfter: 60 });
    expect(limiter.check('key')).toMatchObject({ allowed: false, retryAfter: 60 });
    expect(limiter.consume('other').allowed).toBe(true);

    vi.advanceTimersByTime(60);
    expect(limiter.check('key')).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.consume('key').allowed).toBe(true);
    expect(limiter.consume('key').allowed).toBe(false);
    limiter.dispose();
  });
});

describe('Cron trigger', () => {
  let executor: CronTriggerExecutor;
  let onFire: ReturnType<typeof firing>;
  const everyMinute: CronTriggerConfig = { expression: '* * * * *', enabled: true };

  beforeEach(() => {
    onFire = firing();
    executor = new CronTriggerExecutor({ onFire });
  });

  afterEach(() => {
    executor.dispose();
  });

  it.each<[string, Partial<CronTriggerConfig>, string[]]>([
    ['a good config', { timezone: 'Europe/Berlin', maxConcurrent: 1 }, []],
    ['no expression', { expression: '' }, ['Cron expression is required']],
    ['a bad expression', { expression: 'nope' }, ['Invalid cron expression: nope']],
    ['a bad time zone', { timezone: 'Mars/Base' }, ['Invalid timezone: Mars/Base']],
    ['no concurrency at all', { maxConcurrent: 0 }, ['maxConcurrent must be at least 1']],
  ])('validates %s', (_name, config, errors) => {
    expect(validateCronTriggerConfig({ ...everyMinute, ...config })).toEqual(errors);
  });

  it('refuses to register a bad expression', () => {
    expect(() => executor.register('wf', { ...everyMinute, expression: 'nope' })).toThrow(
      'Invalid cron expression: nope'
    );
    expect(executor.getAll()).toEqual([]);
  });

  it('fires only while it is registered and enabled', async () => {
    const id = executor.register('wf', { ...everyMinute, enabled: false });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onFire).not.toHaveBeenCalled();

    executor.enable(id);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onFire).toHaveBeenCalledTimes(1);

    executor.unregister(id);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onFire).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await expect(executor.fire(id)).resolves.toEqual({
      triggered: false,
      reason: 'Trigger not found',
    });
  });

  it('fires at once with runImmediately, unless it is disabled', async () => {
    executor.register('wf', { ...everyMinute, runImmediately: true, enabled: false });
    executor.register('wf', { ...everyMinute, runImmediately: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(onFire).toHaveBeenCalledTimes(1);
  });

  it('hands the input to the run, built from the context when it is a function', async () => {
    const id = executor.register('wf', {
      ...everyMinute,
      timezone: 'UTC',
      input: (context) => ({ day: new Date(context.timestamp).toISOString().slice(0, 10) }),
    });

    await expect(executor.fire(id)).resolves.toMatchObject({ triggered: true, runId: 'run-123' });
    expect(onFire.mock.calls[0][1]).toEqual({
      triggerId: id,
      triggerType: 'cron',
      timestamp: Date.now(),
      payload: { day: '2026-01-01' },
      metadata: {
        expression: '* * * * *',
        timezone: 'UTC',
        scheduled: Date.parse('2026-01-01T00:01:00Z'),
      },
    });
    expect(executor.getState(id)).toMatchObject({ runCount: 1, activeRuns: 0 });
  });

  it('skips a fire whose condition is not met', async () => {
    const id = executor.register('wf', { ...everyMinute, condition: () => false });

    await expect(executor.fire(id)).resolves.toMatchObject({
      triggered: false,
      skipped: true,
      reason: 'Condition not met',
    });
    expect(onFire).not.toHaveBeenCalled();
  });

  it('records a failed run and is free for the next one', async () => {
    const id = executor.register('wf', { ...everyMinute, maxConcurrent: 1 });
    onFire.mockRejectedValueOnce(new Error('queue down'));

    await expect(executor.fire(id)).resolves.toMatchObject({
      triggered: false,
      reason: 'queue down',
    });
    expect(executor.getState(id)).toMatchObject({
      runCount: 0,
      errorCount: 1,
      lastError: 'queue down',
      activeRuns: 0,
    });
    await expect(executor.fire(id)).resolves.toMatchObject({ triggered: true });
  });

  it.each([
    [1, 'Max concurrent runs reached: 1'],
    [undefined, 'Fire already in progress'],
  ])('skips a fire while one is in flight (maxConcurrent %s)', async (maxConcurrent, reason) => {
    let finish!: (runId: string) => void;
    onFire.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const id = executor.register('wf', { ...everyMinute, maxConcurrent });

    const first = executor.fire(id);
    await expect(executor.fire(id)).resolves.toMatchObject({
      triggered: false,
      skipped: true,
      reason,
    });

    finish('run-1');
    await expect(first).resolves.toMatchObject({ triggered: true, runId: 'run-1' });
    await expect(executor.fire(id)).resolves.toMatchObject({ triggered: true });
  });

  it('skips an occurrence only while maxConcurrent runs are still going', async () => {
    const finish: (() => void)[] = [];
    onFire.mockImplementation(() => new Promise((resolve) => finish.push(() => resolve('run'))));
    const id = executor.register('wf', { ...everyMinute, maxConcurrent: 2 });

    await vi.advanceTimersByTimeAsync(30_000 + 2 * 60_000);
    expect(onFire).toHaveBeenCalledTimes(2);
    expect(executor.getState(id)?.activeRuns).toBe(2);

    finish[0]();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onFire).toHaveBeenCalledTimes(3);
  });

  it.each<[string, Partial<CronTriggerConfig>, () => Promise<string>]>([
    ['cannot start', {}, () => Promise.reject(new Error('down'))],
    ['is not wanted', { condition: () => false }, async () => 'run'],
  ])('tries an occurrence whose run %s once, not every minute', async (_name, config, fire) => {
    onFire.mockImplementation(fire);
    const condition = vi.fn(config.condition ?? (() => true));
    const id = executor.register('wf', {
      expression: '0 9 * * *',
      timezone: 'UTC',
      enabled: true,
      condition,
    });

    await vi.advanceTimersByTimeAsync(10 * 60 * 60_000);
    expect(condition).toHaveBeenCalledTimes(1);
    expect(condition.mock.calls[0][0].metadata).toMatchObject({
      scheduled: Date.parse('2026-01-01T09:00:00Z'),
    });
    expect(executor.getState(id)?.nextRun).toBe(Date.parse('2026-01-02T09:00:00Z'));
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(condition).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      true,
      [
        '2026-01-01T00:01:00.000Z',
        '2026-01-01T00:02:00.000Z',
        '2026-01-01T00:03:00.000Z',
        '2026-01-01T00:04:00.000Z',
      ],
    ],
    [false, ['2026-01-01T00:04:00.000Z']],
  ])('fires what a late timer missed when catchUp is %s', async (catchUp, expected) => {
    executor.register('wf', { ...everyMinute, catchUp });

    vi.setSystemTime(new Date('2026-01-01T00:03:30Z'));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(onFire.mock.calls.map(([, c]) => new Date(c.timestamp).toISOString())).toEqual(expected);
  });

  it.each<[string, (id: string) => void]>([
    ['disabled', (id) => executor.disable(id)],
    ['unregistered', (id) => executor.unregister(id)],
    ['disposed of', () => executor.dispose()],
  ])('stops catching up once the trigger is %s', async (_what, stop) => {
    const id = executor.register('wf', { ...everyMinute, catchUp: true });
    onFire.mockImplementationOnce(async () => {
      stop(id);
      return 'run-1';
    });

    vi.setSystemTime(Date.now() + 5 * 60_000);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onFire).toHaveBeenCalledTimes(1);
  });

  it('replays the occurrences since a moment, up to a limit and only with catchUp', async () => {
    const since = Date.parse('2025-12-31T23:57:30Z');
    const plain = executor.register('wf', everyMinute);
    const catching = executor.register('wf', { ...everyMinute, catchUp: true });

    expect(await executor.catchUp(plain, since)).toEqual([]);
    await executor.catchUp(catching, since, 2);
    const replayed = onFire.mock.calls.map(([, c]) => new Date(c.timestamp).toISOString());
    expect(replayed).toEqual(['2025-12-31T23:58:00.000Z', '2025-12-31T23:59:00.000Z']);
  });
});

describe('Webhook trigger', () => {
  let executor: WebhookTriggerExecutor;
  let onFire: ReturnType<typeof firing>;

  beforeEach(() => {
    onFire = firing();
    executor = new WebhookTriggerExecutor({ onFire });
  });

  afterEach(() => {
    executor.dispose();
  });

  const listen = (config: Partial<WebhookTriggerConfig> = {}) =>
    executor.register('wf', { path: '/hook', method: 'POST', ...config });
  const send = (request: Partial<WebhookRequest> = {}) =>
    executor.handle({ method: 'POST', path: '/hook', headers: {}, ...request });
  const status = async (request?: Partial<WebhookRequest>) =>
    (await send(request))?.response.status;

  it.each<[string, Partial<WebhookTriggerConfig>, string[]]>([
    ['a good config', { auth: { type: 'bearer', secret: 's' } }, []],
    ['open access', { auth: { type: 'none' } }, []],
    ['no path', { path: '' }, ['Path is required']],
    ['a relative path', { path: 'hook' }, ['Path must start with /']],
    [
      'an unknown method',
      { method: 'TRACE' as WebhookTriggerConfig['method'] },
      ['Invalid method: TRACE'],
    ],
    [
      'auth without a secret',
      { auth: { type: 'hmac' } },
      ['Auth secret is required for non-none auth types'],
    ],
    [
      'a rate limit of nothing',
      { rateLimit: { requests: 0, window: 999 } },
      ['Rate limit requests must be at least 1', 'Rate limit window must be at least 1000ms'],
    ],
  ])('validates %s', (_name, config, errors) => {
    expect(validateWebhookTriggerConfig({ path: '/hook', method: 'POST', ...config })).toEqual(
      errors
    );
  });

  it('accepts a request and hands the run its payload, headers and origin', async () => {
    const id = listen({ transformPayload: (body) => ({ wrapped: body }) });

    const result = await send({
      method: 'post',
      headers: { 'X-Id': ['a', 'b'], 'x-none': undefined },
      body: { order: 1 },
      query: { v: '2' },
      ip: '10.0.0.1',
    });

    expect(result).toEqual({
      triggered: true,
      runId: 'run-123',
      response: { status: 202, body: { accepted: true, runId: 'run-123', triggerId: id } },
    });
    expect(onFire.mock.calls[0][0]).toMatchObject({ id, workflowName: 'wf', triggerCount: 1 });
    expect(onFire.mock.calls[0][1]).toEqual({
      triggerId: id,
      triggerType: 'webhook',
      timestamp: Date.now(),
      payload: { wrapped: { order: 1 } },
      headers: { 'x-id': 'a, b' },
      metadata: { path: '/hook', method: 'post', query: { v: '2' }, ip: '10.0.0.1' },
    });
  });

  it('answers only for a registered, enabled path and method', async () => {
    const id = listen();
    expect(await send({ path: '/other' })).toBeNull();
    expect(await send({ method: 'GET' })).toBeNull();

    executor.disable(id);
    expect(await send()).toBeNull();
    executor.enable(id);
    expect(await status()).toBe(202);

    executor.unregister(id);
    expect(await send()).toBeNull();
    expect(onFire).toHaveBeenCalledTimes(1);
  });

  const body = { order: 1 };
  const raw = '{ "order": 1 }';
  const sign = (algorithm: 'sha256' | 'sha512', payload: string, secret = 's3cret') =>
    createHmac(algorithm, secret).update(payload).digest('hex');
  const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString('base64')}`;

  it.each<
    [string, WebhookTriggerConfig['auth'], Partial<WebhookRequest>, Partial<WebhookRequest>[]]
  >([
    [
      'bearer',
      { type: 'bearer', secret: 's3cret' },
      { headers: { Authorization: 'Bearer s3cret' } },
      [
        {},
        { headers: { authorization: 'Bearer wrong' } },
        { headers: { authorization: 'Bearer ' } },
        { headers: { authorization: 's3cret' } },
      ],
    ],
    [
      'basic',
      { type: 'basic', secret: 'ann:pw' },
      { headers: { authorization: basic('ann:pw') } },
      [
        {},
        { headers: { authorization: basic('ann:no') } },
        { headers: { authorization: 'Bearer ann:pw' } },
      ],
    ],
    [
      'api-key',
      { type: 'api-key', secret: 's3cret' },
      { headers: { 'X-Api-Key': ['s3cret'] } },
      [{}, { headers: { 'x-api-key': 'wrong' } }, { headers: { 'x-api-key': '' } }],
    ],
    [
      'api-key in a header of its own',
      { type: 'api-key', secret: 's3cret', headerName: 'x-key' },
      { headers: { 'x-key': 's3cret' } },
      [{ headers: { 'x-api-key': 's3cret' } }],
    ],
    [
      'hmac',
      { type: 'hmac', secret: 's3cret' },
      { body, headers: { 'x-signature': sign('sha256', JSON.stringify(body)) } },
      [
        { body },
        { body: { order: 2 }, headers: { 'x-signature': sign('sha256', JSON.stringify(body)) } },
        {
          body,
          headers: { 'x-signature': sign('sha256', JSON.stringify(body), 'other') },
        },
        { body, headers: { 'x-signature': sign('sha512', JSON.stringify(body)) } },
      ],
    ],
    [
      'hmac of the raw body with sha512 in a header of its own',
      { type: 'hmac', secret: 's3cret', algorithm: 'sha512', headerName: 'x-hub' },
      { body, rawBody: raw, headers: { 'x-hub': sign('sha512', raw) } },
      [
        {
          body,
          rawBody: raw,
          headers: { 'x-hub': sign('sha512', JSON.stringify(body)) },
        },
        { body, rawBody: raw, headers: { 'x-hub': sign('sha256', raw) } },
      ],
    ],
  ])('lets in only requests that pass %s auth', async (_name, auth, good, bad) => {
    const id = listen({ auth });
    for (const request of bad) expect(await status(request)).toBe(401);
    expect(onFire).not.toHaveBeenCalled();
    expect(executor.getState(id)?.errorCount).toBe(bad.length);

    expect(await status(good)).toBe(202);
  });

  it.each<WebhookTriggerConfig['auth']>([
    { type: 'bearer' },
    { type: 'basic' },
    { type: 'hmac' },
    { type: 'api-key' },
    { type: 'oauth' as 'bearer', secret: 's' },
  ])('refuses every request when its auth cannot be checked: %o', async (auth) => {
    listen({ auth });
    const headers = {
      authorization: auth?.type === 'basic' ? basic('') : 'Bearer ',
      'x-signature': 'x',
      'x-api-key': 'x',
    };
    expect(await status({ headers })).toBe(401);
    expect(onFire).not.toHaveBeenCalled();
  });

  it('limits each client apart and tells it when to come back', async () => {
    listen({ rateLimit: { requests: 1, window: 4000 } });
    expect(await status({ ip: 'a' })).toBe(202);

    const refused = await send({ ip: 'a' });
    expect(refused?.triggered).toBe(false);
    expect(refused?.response).toEqual({
      status: 429,
      headers: {
        'Retry-After': '4',
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(Math.ceil((Date.now() + 4000) / 1000)),
      },
      body: { error: 'Rate limit exceeded', retryAfter: 4000 },
    });
    expect(await status({ ip: 'b' })).toBe(202);

    vi.advanceTimersByTime(4000);
    expect(await status({ ip: 'a' })).toBe(202);
  });

  it('runs a delivery once within the window, for each trigger apart', async () => {
    const dedup = {
      deduplicationKey: (payload: unknown) => (payload as { id: string }).id,
      deduplicationWindow: 1000,
    };
    listen(dedup);
    listen({ ...dedup, path: '/other' });

    expect((await send({ body: { id: 'x' } }))?.triggered).toBe(true);
    expect(await send({ body: { id: 'x' } })).toEqual({
      triggered: false,
      response: {
        status: 200,
        body: { deduplicated: true, message: 'Request already processed' },
      },
    });
    expect((await send({ body: { id: 'y' } }))?.triggered).toBe(true);
    expect((await send({ path: '/other', body: { id: 'x' } }))?.triggered).toBe(true);

    vi.advanceTimersByTime(1000);
    expect((await send({ body: { id: 'x' } }))?.triggered).toBe(true);
  });

  it('takes a delivery again that it did not accept the first time', async () => {
    listen({
      deduplicationKey: (payload: unknown) => (payload as { id: string }).id,
      deduplicationWindow: 60_000,
      validatePayload: (payload) => (payload as { ok?: boolean }).ok !== false,
    });
    onFire.mockRejectedValueOnce(new Error('down'));

    expect(await status({ body: { id: 'x' } })).toBe(500);
    expect(await status({ body: { id: 'x', ok: false } })).toBe(400);
    expect(await status({ body: { id: 'x' } })).toBe(202);
    expect(await status({ body: { id: 'x' } })).toBe(200);
    expect(onFire).toHaveBeenCalledTimes(2);
  });

  it('refuses a payload its validator turns down', async () => {
    listen({ validatePayload: (payload) => (payload as { ok?: boolean }).ok === true });

    expect(await status({ body: { ok: false } })).toBe(400);
    expect(onFire).not.toHaveBeenCalled();
    expect(await status({ body: { ok: true } })).toBe(202);
  });

  it('answers 500 without the reason when the run cannot start', async () => {
    const id = listen();
    onFire.mockRejectedValueOnce(new Error('password of the db is wrong'));

    const result = await send();
    expect(result).toEqual({
      triggered: false,
      response: { status: 500, body: { error: 'Internal server error' } },
    });
    expect(executor.getState(id)).toMatchObject({
      errorCount: 1,
      lastError: 'password of the db is wrong',
    });
  });
});

describe('Trigger manager', () => {
  let manager: DefaultTriggerManager;
  let onTriggerFire: ReturnType<typeof firing>;

  beforeEach(async () => {
    onTriggerFire = firing();
    manager = createTriggerManager({ onTriggerFire });
    await manager.start();
  });

  afterEach(() => {
    manager.dispose();
  });

  const add = (type: WorkflowTrigger['type'], config: WorkflowTrigger['config'], enabled = true) =>
    manager.register({ workflowName: 'wf', type, config, enabled });
  const post = { method: 'POST', path: '/hook', headers: {}, body: { n: 1 } };

  it('runs a cron trigger until it is disabled, and again once enabled', async () => {
    const id = await add('cron', cronTrigger('* * * * *'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onTriggerFire).toHaveBeenCalledTimes(1);
    expect(await manager.get(id)).toMatchObject({ triggerCount: 1, lastTriggered: Date.now() });

    await manager.disable(id);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onTriggerFire).toHaveBeenCalledTimes(1);
    expect(await manager.listEnabled()).toEqual([]);

    await manager.enable(id);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onTriggerFire).toHaveBeenCalledTimes(2);
  });

  it('answers a webhook until it is disabled or removed', async () => {
    const id = await add('webhook', webhookTrigger('/hook'));
    expect(await manager.handleWebhook(post)).toMatchObject({
      triggered: true,
      runId: 'run-123',
    });

    await manager.disable(id);
    expect(await manager.handleWebhook(post)).toBeNull();
    await manager.enable(id);
    expect((await manager.handleWebhook(post))?.triggered).toBe(true);

    await manager.unregister(id);
    expect(await manager.handleWebhook(post)).toBeNull();
    expect(await manager.get(id)).toBeNull();
  });

  it('runs an event trigger for the events it asks for, until it is disabled or removed', async () => {
    const id = await add(
      'event',
      eventTrigger('user.created', {
        source: 'api',
        filter: (payload) => (payload as { age: number }).age > 17,
        transform: (payload) => ({ user: (payload as { id: number }).id }),
      })
    );
    const emit = async (type: string, payload: unknown) => {
      manager.emitEvent(type, payload);
      await vi.advanceTimersByTimeAsync(0);
    };
    const adult = { source: 'api', age: 18, id: 7 };

    await emit('user.deleted', adult);
    await emit('user.created', { ...adult, source: 'import' });
    await emit('user.created', { ...adult, age: 17 });
    expect(onTriggerFire).not.toHaveBeenCalled();

    await emit('user.created', adult);
    expect(onTriggerFire).toHaveBeenCalledTimes(1);
    expect(onTriggerFire.mock.calls[0][1]).toMatchObject({
      triggerId: id,
      triggerType: 'event',
      payload: { user: 7 },
      metadata: { eventType: 'user.created', source: 'api' },
    });
    expect((await manager.get(id))?.triggerCount).toBe(1);

    await manager.disable(id);
    await emit('user.created', adult);
    expect(onTriggerFire).toHaveBeenCalledTimes(1);

    await manager.enable(id);
    await emit('user.created', adult);
    expect(onTriggerFire).toHaveBeenCalledTimes(2);

    await manager.unregister(id);
    await emit('user.created', adult);
    expect(onTriggerFire).toHaveBeenCalledTimes(2);
  });

  it('fires by hand with the context given, and tells the subscribers', async () => {
    const seen: [string, string][] = [];
    const unsubscribe = manager.onTrigger((trigger, context) =>
      seen.push([trigger.id, context.triggerType])
    );
    const id = await add('cron', cronTrigger('0 0 1 1 *'));

    expect(await manager.fire(id, { payload: { by: 'ann' } })).toBe('run-123');
    expect(onTriggerFire.mock.calls[0][1]).toEqual({
      triggerId: id,
      triggerType: 'manual',
      timestamp: Date.now(),
      payload: { by: 'ann' },
    });
    unsubscribe();
    await manager.fire(id);

    expect(seen).toEqual([[id, 'manual']]);
    expect((await manager.get(id))?.triggerCount).toBe(2);
    await expect(manager.fire('gone')).rejects.toThrow('Trigger not found: gone');
  });

  it('does nothing before it is started', async () => {
    const idle = createTriggerManager();
    await expect(
      idle.register({
        workflowName: 'wf',
        type: 'cron',
        config: cronTrigger('* * * * *'),
        enabled: true,
      })
    ).rejects.toThrow('not started');
    await expect(idle.handleWebhook(post)).rejects.toThrow('not started');
    await expect(idle.fire('x')).rejects.toThrow('not started');
    idle.dispose();
  });

  it('brings back the triggers of its store after a restart, past one that is broken', async () => {
    const store = new InMemoryTriggerStore();
    const before = createTriggerManager({ store });
    await before.start();
    const register = (type: WorkflowTrigger['type'], config: WorkflowTrigger['config']) =>
      before.register({ workflowName: 'wf', type, config, enabled: true });
    const broken = await register('webhook', webhookTrigger('/broken'));
    const cron = await register('cron', cronTrigger('* * * * *'));
    await register('webhook', webhookTrigger('/hook'));
    await register('event', eventTrigger('user.created'));
    const off: string[] = [];
    for (const [type, config] of [
      ['cron', cronTrigger('*/2 * * * *')],
      ['webhook', webhookTrigger('/off')],
      ['event', eventTrigger('user.deleted')],
    ] as const) {
      off.push(await register(type, config));
      await before.disable(off.at(-1)!);
    }
    before.dispose();
    await store.update(broken, { config: webhookTrigger('no-slash') });

    manager.dispose();
    manager = createTriggerManager({ store, onTriggerFire });
    await manager.start();

    expect(await manager.get(broken)).toMatchObject({
      errorCount: 1,
      lastError: expect.stringContaining('Invalid webhook trigger config'),
    });
    expect((await manager.handleWebhook(post))?.triggered).toBe(true);
    expect(await manager.handleWebhook({ ...post, path: '/off' })).toBeNull();
    manager.emitEvent('user.created', {});
    manager.emitEvent('user.deleted', {});
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onTriggerFire.mock.calls.map(([, context]) => context.triggerType).sort()).toEqual([
      'cron',
      'cron',
      'event',
      'webhook',
    ]);
    expect((await manager.get(cron))?.triggerCount).toBe(2);

    for (const id of off) await manager.enable(id);
    expect((await manager.handleWebhook({ ...post, path: '/off' }))?.triggered).toBe(true);
  });

  it('takes over a trigger registered again, with the enabled given', async () => {
    const id = await add('webhook', webhookTrigger('/hook'));
    expect(await add('webhook', webhookTrigger('/hook'), false)).toBe(id);
    expect(await manager.handleWebhook(post)).toBeNull();
    expect(await add('webhook', webhookTrigger('/hook'))).toBe(id);
    expect((await manager.handleWebhook(post))?.triggered).toBe(true);
  });

  it.each<[string, WorkflowTrigger['type'], WorkflowTrigger['config']]>([
    ['Invalid webhook trigger config', 'webhook', webhookTrigger('no-slash')],
    ['Invalid cron expression: nope', 'cron', cronTrigger('nope')],
    ['Invalid timezone: Mars/Base', 'cron', cronTrigger('* * * * *', { timezone: 'Mars/Base' })],
  ])('refuses a trigger that could never fire and keeps nothing of it: %s', async (...given) => {
    const [message, type, config] = given;
    await expect(add(type, config)).rejects.toThrow(message);
    expect(await manager.list()).toEqual([]);
  });

  it('keeps a trigger registered as disabled quiet until it is enabled', async () => {
    const ids = [
      await add('webhook', webhookTrigger('/hook'), false),
      await add('event', eventTrigger('user.created'), false),
      await add('cron', cronTrigger('* * * * *'), false),
    ];
    const poke = async () => {
      manager.emitEvent('user.created', {});
      const answered = await manager.handleWebhook(post);
      await vi.advanceTimersByTimeAsync(60_000);
      return answered?.triggered;
    };

    expect(await poke()).toBeUndefined();
    expect(onTriggerFire).not.toHaveBeenCalled();
    for (const id of ids) await manager.enable(id);
    expect(await poke()).toBe(true);
    expect(onTriggerFire).toHaveBeenCalledTimes(3);
  });

  it('fires nothing while stopped, and all of it again after a start', async () => {
    await add('event', eventTrigger('user.created'));
    await add('cron', cronTrigger('* * * * *'));
    manager.stop();
    manager.emitEvent('user.created', {});
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onTriggerFire).not.toHaveBeenCalled();

    await manager.start();
    manager.emitEvent('user.created', {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onTriggerFire).toHaveBeenCalledTimes(2);
  });

  it('tells its subscribers of every kind of trigger, without a workflow to run', async () => {
    const quiet = createTriggerManager();
    await quiet.start();
    const seen: string[] = [];
    quiet.onTrigger(() => {
      throw new Error('subscriber bug');
    });
    quiet.onTrigger((_trigger, context) => seen.push(context.triggerType));
    const register = (type: WorkflowTrigger['type'], config: WorkflowTrigger['config']) =>
      quiet.register({ workflowName: 'wf', type, config, enabled: true });
    const id = await register('webhook', webhookTrigger('/hook'));
    await register('event', eventTrigger('user.created'));

    expect(await quiet.handleWebhook(post)).toMatchObject({
      triggered: true,
      runId: expect.any(String),
    });
    quiet.emitEvent('user.created', {});
    await vi.advanceTimersByTimeAsync(0);
    expect(await quiet.fire(id)).toEqual(expect.any(String));
    expect(seen).toEqual(['webhook', 'event', 'manual']);
    expect((await quiet.getStats()).totalFired).toBe(3);
    quiet.dispose();
  });

  it('counts its triggers by type and what they fired', async () => {
    const id = await add('cron', cronTrigger('0 0 1 1 *'));
    await add('webhook', webhookTrigger('/hook'), false);
    await manager.fire(id);

    expect(await manager.getStats()).toEqual({
      total: 2,
      enabled: 1,
      byType: { cron: 1, webhook: 1, event: 0 },
      totalFired: 1,
      totalErrors: 0,
    });
  });
});
