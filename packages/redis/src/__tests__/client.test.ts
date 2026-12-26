import { describe, it, expect, expectTypeOf, vi, beforeEach } from 'vitest';
import type { RedisClient } from '../types';

type EventCallback = (...args: unknown[]) => void;

function createMockRawClient() {
  const listeners = new Map<string, Set<EventCallback>>();

  return {
    ping: vi.fn().mockResolvedValue('PONG'),
    quit: vi.fn().mockResolvedValue('OK'),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
    setex: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
    expire: vi.fn().mockResolvedValue(1),
    mget: vi.fn().mockResolvedValue([]),
    exists: vi.fn().mockResolvedValue(0),
    incr: vi.fn().mockResolvedValue(1),
    decr: vi.fn().mockResolvedValue(0),
    zadd: vi.fn().mockResolvedValue(1),
    zrange: vi.fn().mockResolvedValue([]),
    zrangebyscore: vi.fn().mockResolvedValue([]),
    zrem: vi.fn().mockResolvedValue(1),
    smembers: vi.fn().mockResolvedValue([]),
    eval: vi.fn().mockResolvedValue(1),
    publish: vi.fn().mockResolvedValue(1),
    subscribe: vi.fn().mockResolvedValue(undefined),
    unsubscribe: vi.fn().mockResolvedValue(undefined),
    scan: vi.fn().mockResolvedValue(['0', []]),
    info: vi.fn().mockResolvedValue(''),
    on: vi.fn((event: string, cb: EventCallback) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
    }),
    off: vi.fn((event: string, cb: EventCallback) => {
      listeners.get(event)?.delete(cb);
    }),
    duplicate: vi.fn(),
    _listeners: listeners,
    _emit(event: string, ...args: unknown[]) {
      listeners.get(event)?.forEach((cb) => cb(...args));
    },
  };
}

function createMockIoRedis(rawClient: ReturnType<typeof createMockRawClient>) {
  function IoRedisMock(_url: string, _options?: Record<string, unknown>) {
    return rawClient;
  }

  IoRedisMock.Cluster = function ClusterMock(
    _nodes: { host: string; port: number }[],
    _options?: Record<string, unknown>
  ) {
    return rawClient;
  };

  const constructorSpy = vi.fn(IoRedisMock) as unknown as {
    (...args: unknown[]): ReturnType<typeof createMockRawClient>;
    Cluster: ReturnType<typeof vi.fn>;
  };

  constructorSpy.Cluster = vi.fn(IoRedisMock.Cluster);

  return constructorSpy;
}

describe('createRedisClient', () => {
  let rawClient: ReturnType<typeof createMockRawClient>;

  beforeEach(() => {
    rawClient = createMockRawClient();
    vi.resetModules();
  });

  it('creates a cluster client from its nodes and connection options', async () => {
    const mockIoRedis = createMockIoRedis(rawClient);
    vi.doMock('ioredis', () => ({ default: mockIoRedis }));
    const nodes = [
      { host: '10.0.0.1', port: 6379 },
      { host: '10.0.0.2', port: 6379 },
    ];
    const natMap = { '172.17.0.2:6379': { host: 'public.example', port: 7000 } };

    const { createRedisClient } = await import('../factory');
    const client = await createRedisClient({
      mode: 'cluster',
      nodes,
      natMap,
      keyPrefix: '{test}:',
      password: 'secret',
      tls: true,
      maxRetriesPerRequest: 7,
      lazyConnect: true,
    });

    expect(mockIoRedis.Cluster).toHaveBeenCalledWith(
      nodes,
      expect.objectContaining({
        keyPrefix: '{test}:',
        scaleReads: 'master',
        lazyConnect: true,
        natMap,
        redisOptions: expect.objectContaining({
          password: 'secret',
          tls: {},
          maxRetriesPerRequest: 7,
        }),
      })
    );
    expect(await client.ping()).toBe('PONG');
  });

  it('waits longer before each cluster reconnect, up to two seconds', async () => {
    const mockIoRedis = createMockIoRedis(rawClient);
    vi.doMock('ioredis', () => ({ default: mockIoRedis }));

    const { createRedisClient } = await import('../factory');
    await createRedisClient({ mode: 'cluster', nodes: [{ host: 'h', port: 7000 }] });

    const { clusterRetryStrategy } = mockIoRedis.Cluster.mock.calls[0][1] as {
      clusterRetryStrategy: (times: number) => number;
    };
    expect([1, 2, 5000].map(clusterRetryStrategy)).toEqual([102, 104, 2000]);
  });
});

describe('wrapClient (via createRedisClient)', () => {
  let rawClient: ReturnType<typeof createMockRawClient>;
  let client: RedisClient;

  beforeEach(async () => {
    rawClient = createMockRawClient();
    vi.resetModules();
    const mockIoRedis = createMockIoRedis(rawClient);
    vi.doMock('ioredis', () => ({ default: mockIoRedis }));
    const { createRedisClient } = await import('../factory');
    client = await createRedisClient({ mode: 'standalone' });
  });

  it('sends every command with its arguments and returns the reply', async () => {
    type Command = Exclude<keyof typeof rawClient, '_listeners' | '_emit'>;
    const commands: Array<[Command, unknown[], () => Promise<unknown>]> = [
      ['ping', [], () => client.ping()],
      ['quit', [], () => client.quit()],
      ['get', ['k'], () => client.get('k')],
      ['set', ['k', 'v'], () => client.set('k', 'v')],
      ['setex', ['k', 60, 'v'], () => client.setex('k', 60, 'v')],
      ['del', ['a', 'b'], () => client.del('a', 'b')],
      ['expire', ['k', 120], () => client.expire('k', 120)],
      ['mget', ['a', 'b', 'c'], () => client.mget('a', 'b', 'c')],
      ['exists', ['a', 'b'], () => client.exists('a', 'b')],
      ['incr', ['n'], () => client.incr('n')],
      ['decr', ['n'], () => client.decr('n')],
      ['zadd', ['z', 1.5, 'm'], () => client.zadd('z', 1.5, 'm')],
      ['zrange', ['z', 0, '-1'], () => client.zrange('z', 0, '-1')],
      ['zrangebyscore', ['z', '-inf', 5], () => client.zrangebyscore('z', '-inf', 5)],
      ['zrem', ['z', 'a', 'b'], () => client.zrem('z', 'a', 'b')],
      ['smembers', ['s'], () => client.smembers('s')],
      [
        'eval',
        ['return 1', 2, 'k1', 'k2', 'a', 3],
        () => client.eval('return 1', 2, 'k1', 'k2', 'a', 3),
      ],
      ['publish', ['chan', 'msg'], () => client.publish('chan', 'msg')],
      ['info', ['cluster'], () => client.info('cluster')],
      ['info', [], () => client.info()],
    ];

    for (const [command, args, send] of commands) {
      const reply = Symbol(command);
      rawClient[command].mockReset().mockResolvedValue(reply);

      expect(await send(), command).toBe(reply);
      expect(rawClient[command].mock.calls, command).toEqual([args]);
    }
  });

  it('keys iterates SCAN until the cursor returns to 0', async () => {
    rawClient.scan
      .mockResolvedValueOnce(['17', ['a:1', 'a:2']])
      .mockResolvedValueOnce(['0', ['a:2', 'a:3']]);

    const keys = await client.keys('a:*');

    expect(keys.sort()).toEqual(['a:1', 'a:2', 'a:3']);
    expect(rawClient.scan).toHaveBeenNthCalledWith(1, '0', 'MATCH', 'a:*', 'COUNT', 500);
    expect(rawClient.scan).toHaveBeenNthCalledWith(2, '17', 'MATCH', 'a:*', 'COUNT', 500);
  });

  it('delivers only text messages of exactly the subscribed channel', async () => {
    const cb = vi.fn();
    await client.subscribe('events', cb);
    expect(rawClient.subscribe).toHaveBeenCalledWith('events');

    rawClient._emit('message', 'myapp:events', 'data');
    rawClient._emit('message', 'events', 42);
    expect(cb).not.toHaveBeenCalled();

    rawClient._emit('message', 'events', 'data');
    expect(cb.mock.calls).toEqual([['events', 'data']]);
  });

  it('subscribe without a callback leaves messages to the message listeners', async () => {
    const listener = vi.fn();
    client.on('message', listener);
    await client.subscribe('my-channel');
    expect(rawClient.subscribe).toHaveBeenCalledWith('my-channel');

    rawClient._emit('message', 'my-channel', 'hello');
    expect(listener).toHaveBeenCalledWith('my-channel', 'hello');
  });

  it('keeps every callback subscribed to the same channel and removes all on unsubscribe', async () => {
    const first = vi.fn();
    const second = vi.fn();
    await client.subscribe('chan', first);
    await client.subscribe('chan', second);

    rawClient._emit('message', 'chan', 'one');
    expect(first).toHaveBeenCalledWith('chan', 'one');
    expect(second).toHaveBeenCalledWith('chan', 'one');

    await client.unsubscribe('chan');
    expect(rawClient.unsubscribe).toHaveBeenCalledWith('chan');
    rawClient._emit('message', 'chan', 'two');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(rawClient._listeners.get('message')?.size ?? 0).toBe(0);
  });

  it('unsubscribe without prior subscribe still calls raw unsubscribe', async () => {
    await client.unsubscribe('chan');
    expect(rawClient.unsubscribe).toHaveBeenCalledWith('chan');
    expect(rawClient.off).not.toHaveBeenCalled();
  });

  it('on/off delegate to raw client', () => {
    const handler = vi.fn();
    client.on('error', handler);
    expect(rawClient.on).toHaveBeenCalledWith('error', handler);

    client.off('error', handler);
    expect(rawClient.off).toHaveBeenCalledWith('error', handler);
  });
});

describe('detectRedisMode', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it.each([
    ['cluster_enabled:1\r\ncluster_state:ok', 'cluster'],
    ['cluster_enabled:0', 'standalone'],
  ])('reads %j as %s and closes the connection', async (info, expected) => {
    const rawClient = createMockRawClient();
    rawClient.info.mockResolvedValue(info);
    vi.doMock('ioredis', () => ({ default: createMockIoRedis(rawClient) }));

    const { detectRedisMode } = await import('../factory');
    expect(await detectRedisMode({ host: 'localhost', port: 6379 })).toBe(expected);
    expect(rawClient.quit).toHaveBeenCalled();
  });

  it('quits client even when info throws', async () => {
    const rawClient = createMockRawClient();
    rawClient.info.mockRejectedValue(new Error('connection refused'));
    const mockIoRedis = createMockIoRedis(rawClient);
    vi.doMock('ioredis', () => ({ default: mockIoRedis }));

    const { detectRedisMode } = await import('../factory');
    await expect(detectRedisMode({ host: 'badhost' })).rejects.toThrow('connection refused');
    expect(rawClient.quit).toHaveBeenCalled();
  });
});

describe('keys with prefixes and clusters', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('applies the key prefix to the pattern and strips it from results', async () => {
    const rawClient = createMockRawClient();
    rawClient.scan.mockResolvedValue(['0', ['app[1]:cache:a', 'app[1]:cache:b']]);
    vi.doMock('ioredis', () => ({ default: createMockIoRedis(rawClient) }));

    const { createRedisClient } = await import('../factory');
    const client = await createRedisClient({ keyPrefix: 'app[1]:' });
    const keys = await client.keys('cache:*');

    expect(rawClient.scan).toHaveBeenCalledWith('0', 'MATCH', 'app\\[1\\]:cache:*', 'COUNT', 500);
    expect(keys).toEqual(['cache:a', 'cache:b']);
  });

  it('keeps the key prefix on a duplicated client', async () => {
    const rawClient = createMockRawClient();
    const second = createMockRawClient();
    second.scan.mockResolvedValue(['0', ['app:a']]);
    vi.doMock('ioredis', () => ({ default: createMockIoRedis(rawClient) }));
    rawClient.duplicate.mockReturnValue(second);

    const { createRedisClient } = await import('../factory');
    const client = await createRedisClient({ keyPrefix: 'app:' });

    expect(await client.duplicate().keys('*')).toEqual(['a']);
    expect(second.scan).toHaveBeenCalledWith('0', 'MATCH', 'app:*', 'COUNT', 500);
  });

  it('scans every master node in cluster mode', async () => {
    const rawClient = createMockRawClient();
    const masterA = createMockRawClient();
    const masterB = createMockRawClient();
    masterA.scan.mockResolvedValue(['0', ['{app}:x']]);
    masterB.scan.mockResolvedValue(['0', ['{app}:y']]);
    const nodes = vi.fn().mockReturnValue([masterA, masterB]);
    Object.assign(rawClient, { nodes });
    vi.doMock('ioredis', () => ({ default: createMockIoRedis(rawClient) }));

    const { createRedisClient } = await import('../factory');
    const client = await createRedisClient({
      mode: 'cluster',
      nodes: [{ host: 'h', port: 7000 }],
      keyPrefix: '{app}:',
    });
    const keys = await client.keys('*');

    expect(nodes).toHaveBeenCalledWith('master');
    expect(rawClient.scan).not.toHaveBeenCalled();
    expect(keys.sort()).toEqual(['x', 'y']);
  });
});

describe('scan with prefixes and clusters', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('takes one SCAN step relative to the key prefix', async () => {
    const rawClient = createMockRawClient();
    rawClient.scan.mockResolvedValue(['42', ['app:toolcache:entry:a']]);
    vi.doMock('ioredis', () => ({ default: createMockIoRedis(rawClient) }));

    const { createRedisClient } = await import('../factory');
    const client = await createRedisClient({ keyPrefix: 'app:' });
    const step = await client.scan(0, 'MATCH', 'toolcache:*', 'COUNT', 100);

    expect(rawClient.scan).toHaveBeenCalledWith('0', 'MATCH', 'app:toolcache:*', 'COUNT', 100);
    expect(step).toEqual(['42', ['toolcache:entry:a']]);
  });

  it('walks every master node with one cursor in cluster mode', async () => {
    const rawClient = createMockRawClient();
    const masterA = createMockRawClient();
    const masterB = createMockRawClient();
    masterA.scan
      .mockResolvedValueOnce(['517', ['{app}:a1']])
      .mockResolvedValueOnce(['0', ['{app}:a2']]);
    masterB.scan.mockResolvedValueOnce(['0', ['{app}:b1']]);
    Object.assign(rawClient, { nodes: vi.fn().mockReturnValue([masterA, masterB]) });
    vi.doMock('ioredis', () => ({ default: createMockIoRedis(rawClient) }));

    const { createRedisClient } = await import('../factory');
    const client = await createRedisClient({
      mode: 'cluster',
      nodes: [{ host: 'h', port: 7000 }],
      keyPrefix: '{app}:',
    });

    const steps: Array<[string, string[]]> = [];
    let cursor = '0';
    do {
      const step = await client.scan(cursor, 'MATCH', '*', 'COUNT', 10);
      steps.push(step);
      cursor = step[0];
    } while (cursor !== '0');

    expect(steps).toEqual([
      ['0:517', ['a1']],
      ['1:0', ['a2']],
      ['0', ['b1']],
    ]);
    expect(masterA.scan).toHaveBeenNthCalledWith(2, '517', 'MATCH', '{app}:*', 'COUNT', 10);
  });

  it.each(['2:0', 'x1:0', '1:0x'])('refuses cursor %s of two masters', async (cursor) => {
    const rawClient = createMockRawClient();
    const masters = [createMockRawClient(), createMockRawClient()];
    Object.assign(rawClient, { nodes: vi.fn().mockReturnValue(masters) });
    vi.doMock('ioredis', () => ({ default: createMockIoRedis(rawClient) }));

    const { createRedisClient } = await import('../factory');
    const client = await createRedisClient({
      mode: 'cluster',
      nodes: [{ host: 'h', port: 7000 }],
    });

    await expect(client.scan(cursor, 'MATCH', '*', 'COUNT', 10)).rejects.toThrow(
      'Invalid SCAN cursor'
    );
  });

  it('has every command the core tool cache needs from its Redis client', () => {
    interface ToolCacheRedisClient {
      get(key: string): Promise<string | null>;
      setex(key: string, seconds: number, value: string): Promise<string>;
      del(...keys: string[]): Promise<number>;
      mget(...keys: string[]): Promise<(string | null)[]>;
      zadd(key: string, score: number, member: string): Promise<number>;
      zrange(key: string, start: number, stop: string): Promise<string[]>;
      zrem(key: string, ...members: string[]): Promise<number>;
      incr(key: string): Promise<number>;
      decr(key: string): Promise<number>;
      exists(...keys: string[]): Promise<number>;
      scan(
        cursor: number | string,
        matchToken: 'MATCH',
        pattern: string,
        countToken: 'COUNT',
        count: number | string
      ): Promise<[cursor: string, keys: string[]]>;
    }

    expectTypeOf<RedisClient>().toExtend<ToolCacheRedisClient>();
  });
});

describe('createRedisClient validation', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('rejects a cluster configuration without nodes', async () => {
    vi.doMock('ioredis', () => ({ default: createMockIoRedis(createMockRawClient()) }));
    const { createRedisClient } = await import('../factory');

    await expect(createRedisClient({ mode: 'cluster', nodes: [] })).rejects.toThrow(
      'at least one node'
    );
  });

  it('explains how to install ioredis when it is missing', async () => {
    vi.doMock('ioredis', () => {
      throw new Error("Cannot find package 'ioredis'");
    });
    const { createRedisClient } = await import('../factory');

    await expect(createRedisClient({})).rejects.toThrow('pnpm add ioredis');
  });
});
