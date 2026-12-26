import { describe, it, expect } from 'vitest';
import { createConfigFromEnv, parseClusterNodesEnv } from '../factory';

describe('parseClusterNodesEnv', () => {
  it.each([undefined, 'not json', '{"host":"localhost"}'])('returns null for %j', (input) => {
    expect(parseClusterNodesEnv(input)).toBeNull();
  });

  it('keeps valid nodes and filters out the rest', () => {
    const input = JSON.stringify([
      { host: '10.0.0.1', port: 6379 },
      { host: 123, port: 6380 },
      { host: '10.0.0.3', port: 'invalid' },
      null,
      { host: '10.0.0.4', port: 6381 },
    ]);
    expect(parseClusterNodesEnv(input)).toEqual([
      { host: '10.0.0.1', port: 6379 },
      { host: '10.0.0.4', port: 6381 },
    ]);
  });
});

describe('createConfigFromEnv', () => {
  it('creates standalone config with defaults', () => {
    const config = createConfigFromEnv({});
    expect(config).toEqual({
      mode: 'standalone',
      url: undefined,
      host: 'localhost',
      port: 6379,
      password: undefined,
      keyPrefix: 'cogitator:',
    });
  });

  it('prefers REDIS_URL over REDIS_HOST and REDIS_PORT', () => {
    expect(
      createConfigFromEnv({
        REDIS_URL: ' redis://myhost:1234 ',
        REDIS_HOST: 'other',
        REDIS_PORT: '7777',
      })
    ).toEqual({
      mode: 'standalone',
      url: 'redis://myhost:1234',
      password: undefined,
      keyPrefix: 'cogitator:',
    });
  });

  it('creates standalone config from host and port', () => {
    expect(
      createConfigFromEnv({ REDIS_HOST: 'myredis.example.com', REDIS_PORT: '7777' })
    ).toMatchObject({ mode: 'standalone', host: 'myredis.example.com', port: 7777 });
  });

  it('uses default port for invalid REDIS_PORT', () => {
    const config = createConfigFromEnv({
      REDIS_PORT: 'not-a-number',
    });
    expect((config as { port?: number }).port).toBe(6379);
  });

  it('creates cluster config with a hash-tagged prefix when REDIS_CLUSTER_NODES is set', () => {
    const nodes = [
      { host: '10.0.0.1', port: 6379 },
      { host: '10.0.0.2', port: 6379 },
    ];
    expect(createConfigFromEnv({ REDIS_CLUSTER_NODES: JSON.stringify(nodes) })).toEqual({
      mode: 'cluster',
      nodes,
      password: undefined,
      keyPrefix: '{cogitator}:',
    });
  });

  it.each([
    ['host and port', { REDIS_HOST: 'h' }],
    ['a url', { REDIS_URL: 'redis://h:1' }],
    ['a cluster', { REDIS_CLUSTER_NODES: '[{"host":"h","port":1}]' }],
  ])('carries the password and key prefix over to %s', (_name, env) => {
    expect(
      createConfigFromEnv({ ...env, REDIS_PASSWORD: 'secret123', REDIS_KEY_PREFIX: 'myapp:' })
    ).toMatchObject({ password: 'secret123', keyPrefix: 'myapp:' });
  });

  it('throws instead of falling back to localhost when REDIS_CLUSTER_NODES is invalid', () => {
    expect(() => createConfigFromEnv({ REDIS_CLUSTER_NODES: '10.0.0.1:6379' })).toThrow(
      'REDIS_CLUSTER_NODES'
    );
    expect(() => createConfigFromEnv({ REDIS_CLUSTER_NODES: '[{"host":"a"}]' })).toThrow(
      'REDIS_CLUSTER_NODES'
    );
  });

  it('ignores an empty REDIS_CLUSTER_NODES value', () => {
    expect(createConfigFromEnv({ REDIS_CLUSTER_NODES: '  ' }).mode).toBe('standalone');
  });
});
