import { describe, expect, it } from 'vitest';
import type { ListThreadsOptions } from '@cogitator-ai/types';
import { InMemoryAdapter } from '../adapters/memory';

const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

describe('listThreads', () => {
  it.each<[string, ListThreadsOptions]>([
    ['text that is no JSON', { cursor: Buffer.from('{').toString('base64url') }],
    ['an object', { cursor: cursor({ 0: 1, 1: 'id', length: 2 }) }],
    ['a list of another length', { cursor: cursor([1, 'id', 'more']) }],
    ['a time that is no number', { cursor: cursor(['1', 'id']) }],
    ['an id that is no string', { cursor: cursor([1, { $gt: '' }]) }],
  ])('refuses a cursor that holds %s', async (_name, options) => {
    const memory = new InMemoryAdapter();
    await memory.connect();

    expect(await memory.listThreads(options)).toEqual({
      success: false,
      error: 'listThreads cursor is not valid',
    });
  });

  it('refuses a metadata filter on an object, which a database could read as an operator', async () => {
    const memory = new InMemoryAdapter();
    await memory.connect();
    const metadata = { userId: { $ne: null } } as unknown as ListThreadsOptions['metadata'];

    expect((await memory.listThreads({ metadata })).success).toBe(false);
  });

  it('refuses an invalid date', async () => {
    const memory = new InMemoryAdapter();
    await memory.connect();

    expect((await memory.listThreads({ updatedAfter: new Date('soon') })).success).toBe(false);
  });
});
