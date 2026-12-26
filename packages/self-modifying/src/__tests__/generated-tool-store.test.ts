import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { GeneratedTool } from '@cogitator-ai/types';
import { InMemoryGeneratedToolStore } from '../tool-generation';
import { generated } from './fixtures';

const DAY = 86_400_000;

describe('InMemoryGeneratedToolStore', () => {
  let store: InMemoryGeneratedToolStore;

  const put = (id: string, over: Partial<GeneratedTool> = {}) =>
    store.save(generated('code', { id, name: id, status: 'active', ...over }));
  const use = (toolId: string, success = true, executionTime = 100) =>
    store.recordUsage({ toolId, success, executionTime, timestamp: new Date() });
  const ids = async () => (await store.list()).map(({ id }) => id);

  beforeEach(() => {
    vi.useFakeTimers({ now: 100 * DAY });
    store = new InMemoryGeneratedToolStore();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts the versions of a tool it saves again', async () => {
    await put('a', { version: 9 });
    expect((await store.get('a'))?.version).toBe(1);
    await put('a', { description: 'better' });
    expect(await store.get('a')).toMatchObject({
      version: 2,
      description: 'better',
      updatedAt: new Date(),
    });
    expect(await store.get('missing')).toBeNull();
  });

  it('finds a tool by name unless it is deprecated', async () => {
    await put('old', { name: 'csv', status: 'deprecated' });
    expect(await store.getByName('csv')).toBeNull();
    await put('new', { name: 'csv' });
    expect((await store.getByName('csv'))?.id).toBe('new');
  });

  it('lists by status and score, the best first', async () => {
    await put('low', { validationScore: 0.2 });
    await put('none');
    await put('high', { validationScore: 0.9, status: 'validated' });
    expect(await ids()).toEqual(['high', 'low', 'none']);
    expect((await store.list({ minScore: 0.2 })).map(({ id }) => id)).toEqual(['high', 'low']);
    expect((await store.list({ minScore: 0 })).map(({ id }) => id)).toEqual(['high', 'low']);
    expect((await store.list({ status: 'active' })).map(({ id }) => id)).toEqual(['low', 'none']);
  });

  it('promotes only a validated tool and says why one was deprecated', async () => {
    await put('a', { status: 'validated', metadata: { gapId: 'g' } });
    await put('b', { status: 'pending_validation' });
    expect(await store.promoteToActive('b')).toBe(false);
    expect(await store.promoteToActive('a')).toBe(true);
    expect((await store.get('a'))?.status).toBe('active');
    expect(await store.deprecate('a', 'fails often')).toBe(true);
    expect(await store.get('a')).toMatchObject({
      status: 'deprecated',
      metadata: {
        gapId: 'g',
        deprecationReason: 'fails often',
        deprecatedAt: new Date().toISOString(),
      },
    });
    expect(await store.updateStatus('b', 'validated')).toBe(true);
    expect((await store.get('b'))?.status).toBe('validated');
    for (const change of [
      store.promoteToActive('x'),
      store.deprecate('x'),
      store.updateStatus('x', 'active'),
      store.delete('x'),
    ]) {
      expect(await change).toBe(false);
    }
  });

  it('measures how a tool does and forgets it with the tool', async () => {
    await put('a');
    expect(await store.getMetrics('a')).toBeNull();
    await use('a', true, 100);
    vi.advanceTimersByTime(DAY);
    await use('a', false, 300);
    expect(await store.getMetrics('a')).toEqual({
      totalUsage: 2,
      successCount: 1,
      failureCount: 1,
      averageExecutionTime: 200,
      lastUsed: new Date(),
      successRate: 0.5,
    });
    expect(await store.get('a')).toMatchObject({ usageCount: 2, lastUsed: new Date() });
    expect(await store.delete('a')).toBe(true);
    expect(await store.getMetrics('a')).toBeNull();
  });

  it('keeps the last 1000 records of a tool', async () => {
    await put('a');
    await use('a', false);
    for (let i = 0; i < 1000; i++) await use('a');
    expect(await store.getMetrics('a')).toMatchObject({ totalUsage: 1000, failureCount: 0 });
  });

  it('ranks active tools by success and use', async () => {
    for (const id of ['once', 'bad', 'unused', 'often']) await put(id);
    await put('retired', { status: 'deprecated' });
    for (let i = 0; i < 5; i++) {
      await use('often');
      await use('retired');
      await use('bad', false);
    }
    await use('once');
    const top = async (limit?: number) =>
      (await store.getTopTools(limit)).map(({ tool }) => tool.id);
    expect(await top()).toEqual(['often', 'once', 'bad']);
    expect(await top(1)).toEqual(['often']);
  });

  it('finds similar tools by the words that matter', async () => {
    await put('a', { name: 'csv_parser', description: 'Parse CSV files into JSON' });
    await put('b', { name: 'json_formatter', description: 'Format JSON data' });
    await put('c', { name: 'other', description: 'the and with from it' });
    await put('d', { name: 'gone', description: 'parse csv', status: 'deprecated' });
    const similar = async (text: string, limit?: number) =>
      (await store.findSimilar(text, limit)).map(({ id }) => id);
    expect(await similar('PARSE the json')).toEqual(['a', 'b']);
    expect(await similar('format json with it')).toEqual(['b', 'a']);
    expect(await similar('format json', 1)).toEqual(['b']);
    expect(await similar('json')).toEqual(['b', 'a']);
    expect(await similar('csv')).toEqual(['a']);
    expect(await similar('the and with from it')).toEqual([]);
  });

  it('cleans up what is old, unused or deprecated, never an active tool', async () => {
    const old = new Date(Date.now() - 10 * DAY);
    const fill = async () => {
      store = new InMemoryGeneratedToolStore();
      await put('active', { createdAt: old });
      await put('stale', { createdAt: old, status: 'validated' });
      await put('used', { status: 'deprecated', usageCount: 5 });
      await put('unused', { status: 'deprecated' });
    };
    await fill();
    expect(await store.cleanup({ maxAge: 9 * DAY })).toBe(1);
    expect(await ids()).toEqual(['active', 'used', 'unused']);
    await fill();
    expect(await store.cleanup({ maxAge: 10 * DAY, minUsage: 5 })).toBe(1);
    expect(await ids()).toEqual(['active', 'stale', 'used']);
    await fill();
    expect(await store.cleanup({ maxDeprecated: 1 })).toBe(1);
    expect(await ids()).toEqual(['active', 'stale', 'used']);
    expect(await store.cleanup({ maxDeprecated: 0 })).toBe(1);
    expect(store.getStats()).toEqual({
      total: 2,
      byStatus: { active: 1, validated: 1 },
      totalUsage: 0,
    });
    expect(await store.cleanup({})).toBe(0);
    await fill();
    await use('stale');
    await use('used');
    await store.cleanup({ maxAge: 9 * DAY, maxDeprecated: 0 });
    expect(await store.getMetrics('stale')).toBeNull();
    expect(await store.getMetrics('used')).toBeNull();
  });

  it('sums up the store', async () => {
    await put('a');
    await put('b');
    await put('c', { status: 'deprecated' });
    await use('a');
    await use('c');
    expect(store.getStats()).toEqual({
      total: 3,
      byStatus: { active: 2, deprecated: 1 },
      totalUsage: 2,
    });
  });
});
