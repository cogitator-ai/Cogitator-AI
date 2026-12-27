import { describe, it, expect } from 'vitest';
import { hash } from '../tools/hash';
import { createToolContext } from './helpers/tool-context';

describe('hash', () => {
  it.each([
    [{}, 'sha256', 'hex', '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'],
    [{ algorithm: 'md5' }, 'md5', 'hex', '5d41402abc4b2a76b9719d911017c592'],
    [{ encoding: 'base64' }, 'sha256', 'base64', 'LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ='],
  ] as const)('of "hello" with %j', async (options, algorithm, encoding, expected) => {
    expect(await hash.execute({ data: 'hello', ...options }, createToolContext())).toEqual({
      hash: expected,
      algorithm,
      encoding,
    });
  });
});
