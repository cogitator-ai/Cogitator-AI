import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vitest';
import type { MockInstance } from 'vitest';
import type { A2ATask, PushNotificationConfig, TaskPushNotificationConfig } from '../types';
import { expectResponse, userMessage } from './helpers';
import { echoCogitator, listen, mockAgent } from './v1-helpers';

const dnsOverrides = vi.hoisted(() => new Map<string, string[]>());

vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  const lookup = ((
    hostname: string,
    options: import('node:dns').LookupAllOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      addresses: import('node:dns').LookupAddress[]
    ) => void
  ) => {
    const override = dnsOverrides.get(hostname);
    if (override) {
      callback(
        null,
        override.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
      );
      return;
    }
    actual.lookup(hostname, options, callback);
  }) as typeof actual.lookup;
  return { ...actual, lookup, default: { ...actual, lookup } };
});

const { A2AServer } = await import('../server');
const {
  InMemoryPushNotificationStore,
  PushNotificationSender,
  isPrivateAddress,
  validateWebhookUrl,
} = await import('../push-notifications');

describe('addresses a webhook may not reach', () => {
  it.each([
    ['0.0.0.0', '0.255.255.255', '1.0.0.0'],
    ['10.0.0.0', '10.255.255.255', '11.0.0.0'],
    ['100.64.0.0', '100.127.255.255', '100.128.0.0'],
    ['127.0.0.0', '127.255.255.255', '128.0.0.0'],
    ['169.254.0.0', '169.254.255.255', '169.255.0.0'],
    ['172.16.0.0', '172.31.255.255', '172.32.0.0'],
    ['192.0.0.0', '192.0.0.255', '192.0.1.0'],
    ['192.0.2.0', '192.0.2.255', '192.0.3.0'],
    ['192.168.0.0', '192.168.255.255', '192.169.0.0'],
    ['198.18.0.0', '198.19.255.255', '198.20.0.0'],
    ['198.51.100.0', '198.51.100.255', '198.51.101.0'],
    ['203.0.113.0', '203.0.113.255', '203.0.114.0'],
    ['224.0.0.0', '255.255.255.255', '223.255.255.255'],
  ])('are %s to %s, and not %s', (first, last, outside) => {
    expect(isPrivateAddress(first)).toBe(true);
    expect(isPrivateAddress(last)).toBe(true);
    expect(isPrivateAddress(outside)).toBe(false);
  });

  it.each([
    '::',
    '::1',
    '::7f00:1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '0:0:0:0:0:ffff:10.0.0.1',
    '64:ff9b::7f00:1',
    'fc00::1',
    'fdff:ffff::1',
    'fe80::1',
    'fe80::1%en0',
    'febf::1',
    'ff02::1',
    '2001:db8::1',
    '2002:7f00:1::',
    '2001:0:4136:e378:8000:63bf:80ff:fffe',
    '::ffff:0:7f00:1',
    '64:ff9b:1::7f00:1',
    'fec0::1',
    '192.88.99.1',
    '100::1',
    '3fff::1',
    '5f00::1',
    'example.com',
    '',
  ])('include %j', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each([
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
    '64:ff9b::808:808',
    'fbff::1',
    '2001:db9::1',
    '2606:db8::1',
    '2001:200::1',
    '3fff:1000::1',
    '64:ff9b:2::1',
    '::1:0:0:0:1',
  ])('do not include %s', (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });

  it.each([
    'http://localhost:3000',
    'http://LOCALHOST./hook',
    'http://api.localhost/hook',
    'http://myhost.local/hook',
    'http://metadata.internal/hook',
    'http://127.1/hook',
    'http://2130706433/hook',
    'http://[::1]:8080',
    'http://[::ffff:127.0.0.1]/hook',
    'http://[2002:7f00:1::]/hook',
    'ftp://example.com/hook',
    'file:///etc/passwd',
    'not-a-url',
  ])('are refused in the webhook URL %s', (url) => {
    expect(() => validateWebhookUrl(url)).toThrow(/private\/internal/);
  });

  it.each([
    'https://hooks.example.com/a',
    'https://local.example.com/a',
    'http://8.8.8.8/hook',
    'https://[2606:4700::1111]/x',
  ])('leave the webhook URL %s alone', (url) => {
    expect(() => validateWebhookUrl(url)).not.toThrow();
  });
});

describe('InMemoryPushNotificationStore', () => {
  it('keeps the configs of each task apart, by the given id or a new one', async () => {
    const store = new InMemoryPushNotificationStore();
    const config: PushNotificationConfig = {
      url: 'https://example.com/hook',
      token: 'tok',
      authentication: { schemes: ['Bearer'], credentials: 'secret-token' },
    };
    const first = await store.create('t1', config);
    const second = await store.create('t1', { ...config, id: 'mine' });
    await store.create('t2', config);

    expect(first).toEqual({ ...config, id: expect.stringMatching(/^pnc_/) });
    expect(second.id).toBe('mine');
    expect(await store.get('t1', 'mine')).toEqual(second);
    expect(await store.get('t2', 'mine')).toBeNull();
    expect(await store.list('t1')).toEqual([first, second]);

    await store.delete('t1', 'mine');
    expect(await store.list('t1')).toEqual([first]);
    store.cleanup('t1');
    expect(await store.list('t1')).toEqual([]);
    expect(await store.get('t1', 'mine')).toBeNull();
    await expect(store.delete('t1', 'mine')).resolves.toBeUndefined();
    expect(await store.list('t2')).toHaveLength(1);
  });
});

describe('webhook deliveries', () => {
  interface Delivery {
    url: string | undefined;
    task: A2ATask;
    token: unknown;
    authorization: string | undefined;
  }
  let hook: Awaited<ReturnType<typeof listen>>;
  let deliveries: Delivery[];
  let stderr: MockInstance<typeof process.stderr.write>;

  beforeAll(async () => {
    hook = await listen((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        deliveries.push({
          url: req.url,
          task: JSON.parse(body) as A2ATask,
          token: req.headers['x-a2a-notification-token'],
          authorization: req.headers.authorization,
        });
        if (req.url === '/redirect') res.writeHead(302, { Location: '/target' });
        res.end();
      });
    });
  });

  afterAll(() => hook.close());

  beforeEach(() => {
    deliveries = [];
    stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    stderr.mockRestore();
    dnsOverrides.clear();
  });

  const task: A2ATask = {
    kind: 'task',
    id: 't1',
    contextId: 'c1',
    status: { state: 'completed', timestamp: '2026-01-01T00:00:00.000Z' },
  };
  const reported = () => stderr.mock.calls.map(([line]) => String(line)).join('');

  async function notify(allowPrivate: boolean, ...configs: PushNotificationConfig[]) {
    const store = new InMemoryPushNotificationStore();
    for (const config of configs) await store.create('t1', config);
    await new PushNotificationSender(store, allowPrivate).notify(task);
  }

  it('reach the other webhooks of the task when one fails', async () => {
    await notify(
      true,
      { url: 'http://127.0.0.1:1' },
      { url: `${hook.url}/a`, token: 'client-token' },
      { url: `${hook.url}/b` }
    );

    expect(deliveries.map((delivery) => delivery.url).sort()).toEqual(['/a', '/b']);
    expect(deliveries.find((delivery) => delivery.url === '/a')).toEqual({
      url: '/a',
      task,
      token: 'client-token',
      authorization: undefined,
    });
    expect(reported()).toContain('Webhook delivery failed for task t1');
  });

  it.each([
    [['Bearer'], 'Bearer c'],
    [['OAuth2', 'bearer'], 'Bearer c'],
    [['Basic'], 'Basic c'],
    [['OAuth2'], undefined],
  ])('carry the credentials under the first known scheme of %j', async (schemes, authorization) => {
    await notify(true, { url: hook.url, authentication: { schemes, credentials: 'c' } });

    expect(deliveries[0].authorization).toBe(authorization);
  });

  it('carry no credentials under a 1.0 scheme that would break out of the header', async () => {
    await notify(true, {
      url: hook.url,
      protocolVersion: '1.0',
      authentication: { schemes: ['Bearer x,Basic'], credentials: 'c' },
    });

    expect(deliveries[0].authorization).toBeUndefined();
  });

  it.each([[['127.0.0.1']], [['8.8.8.8', '10.0.0.1']], [[]]])(
    'are refused when the host resolves to %j at connect time',
    async (addresses) => {
      dnsOverrides.set('rebind.example.com', addresses);

      await notify(false, { url: `http://rebind.example.com:${new URL(hook.url).port}/hook` });

      expect(deliveries).toEqual([]);
      expect(reported()).toContain('resolves to a private/internal address');
    }
  );

  it('are refused for a stored private URL', async () => {
    await notify(false, { url: `${hook.url}/hook` });

    expect(deliveries).toEqual([]);
    expect(reported()).toContain('private/internal');
  });

  it('give up on a receiver that never answers', async () => {
    let reached!: () => void;
    const request = new Promise<void>((resolve) => (reached = resolve));
    const silent = await listen(() => reached());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const notified = notify(true, { url: silent.url }, { url: hook.url });
      await request;
      vi.advanceTimersByTime(9_999);
      expect(reported()).toBe('');
      vi.advanceTimersByTime(1);
      await notified;

      expect(reported()).toContain('timed out after 10000ms');
      expect(deliveries).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await silent.close();
    }
  });

  it('do not follow redirects', async () => {
    await notify(true, { url: `${hook.url}/redirect` });

    expect(deliveries.map((delivery) => delivery.url)).toEqual(['/redirect']);
    expect(reported()).toContain('HTTP 302');
  });

  it('send the task on every status change to a webhook registered with the message', async () => {
    const server = new A2AServer({
      agents: { helper: mockAgent('helper') },
      cogitator: echoCogitator(),
      allowPrivateUrls: true,
    });
    const sent = expectResponse(
      await server.handleJsonRpc({
        jsonrpc: '2.0',
        method: 'message/send',
        params: {
          message: userMessage('Hello'),
          configuration: { pushNotificationConfig: { url: hook.url, token: 'tok' } },
        },
        id: 1,
      })
    );
    const { id } = sent.result as A2ATask;

    await vi.waitFor(() =>
      expect(deliveries.some(({ task: seen }) => seen.status.state === 'completed')).toBe(true)
    );
    for (const { task: seen, token } of deliveries) {
      expect(seen).toMatchObject({ kind: 'task', id });
      expect(seen).not.toHaveProperty('metadata');
      expect(token).toBe('tok');
    }
  });
});

describe('push notification config methods of A2A 0.3', () => {
  async function setup(allowPrivateUrls = false) {
    const server = new A2AServer({
      agents: { helper: mockAgent('helper') },
      cogitator: echoCogitator(),
      allowPrivateUrls,
    });
    const call = async (method: string, params: unknown) =>
      expectResponse(await server.handleJsonRpc({ jsonrpc: '2.0', method, params, id: 1 }));
    const sent = await call('message/send', { message: userMessage('Hello') });
    const taskId = (sent.result as A2ATask).id;
    const config = (action: string, params: unknown) =>
      call(`tasks/pushNotificationConfig/${action}`, params);
    return { taskId, config, call };
  }

  it('get a config by id, or the first one without an id', async () => {
    const { taskId, config } = await setup();
    const set = async (id: string) =>
      config('set', {
        taskId,
        pushNotificationConfig: { id, url: `https://example.com/${id}` },
      });
    await set('c1');
    await set('c2');
    const get = async (extra: object) => config('get', { id: taskId, ...extra });
    const url = (response: Awaited<ReturnType<typeof get>>) =>
      (response.result as TaskPushNotificationConfig).pushNotificationConfig.url;

    expect(url(await get({}))).toBe('https://example.com/c1');
    expect(url(await get({ pushNotificationConfigId: 'c2' }))).toBe('https://example.com/c2');
    expect((await get({ pushNotificationConfigId: 'nope' })).error?.code).toBe(-32602);
  });

  it('refuse a private webhook unless the server allows them', async () => {
    const params = (taskId: string) => ({
      taskId,
      pushNotificationConfig: { url: 'http://localhost:8080/hook' },
    });
    const strict = await setup();
    const open = await setup(true);

    const refused = await strict.config('set', params(strict.taskId));
    expect(refused.error).toMatchObject({
      code: -32602,
      message: expect.stringContaining('private/internal'),
    });
    expect((await strict.config('list', { id: strict.taskId })).result).toEqual([]);
    expect((await open.config('set', params(open.taskId))).error).toBeUndefined();
  });

  it.each([
    [{ taskId: 'task_missing', pushNotificationConfig: { url: 'https://example.com' } }, -32001],
    [{ pushNotificationConfig: { url: 'https://example.com' } }, -32602],
    [{ taskId: 'task_1', pushNotificationConfig: {} }, -32602],
  ])('refuse to set %j', async (params, code) => {
    const { config } = await setup();
    expect((await config('set', params)).error?.code).toBe(code);
  });
});
