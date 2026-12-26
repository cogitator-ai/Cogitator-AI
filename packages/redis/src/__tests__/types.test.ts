import { describe, it, expect } from 'vitest';
import { isClusterConfig, type RedisConfig } from '../types';

describe('isClusterConfig', () => {
  it.each([
    ['nodes without a mode', true, { nodes: [{ host: 'localhost', port: 6379 }] }],
    ['nodes that are not an array', false, { nodes: 'not-an-array' }],
    ['host and port', false, { host: 'localhost', port: 6379 }],
  ])('answers for %s: %s', (_name, expected, config) => {
    expect(isClusterConfig(config as unknown as RedisConfig)).toBe(expected);
  });
});
