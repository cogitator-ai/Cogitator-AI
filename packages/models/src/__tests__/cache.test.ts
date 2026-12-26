import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CACHE_VERSION, ModelCache } from '../cache';
import type { ModelInfo } from '../types';

const home = vi.hoisted(() => ({ dir: '' }));

vi.mock('os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => home.dir,
}));

const model: ModelInfo = {
  id: 'gpt-4',
  provider: 'openai',
  displayName: 'GPT-4',
  pricing: { input: 30, output: 60 },
  contextWindow: 128000,
  capabilities: { supportsTools: true },
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ModelCache in memory', () => {
  it('serves models until the ttl passes, then only as stale ones', async () => {
    const cache = new ModelCache({ storage: 'memory', ttl: 1000 });
    expect(await cache.get()).toBeNull();
    expect(await cache.getStale()).toBeNull();

    await cache.set([model]);
    vi.advanceTimersByTime(1000);
    expect(await cache.get()).toEqual([model]);

    vi.advanceTimersByTime(1);
    expect(await cache.get()).toBeNull();
    expect(await cache.getStale()).toEqual([model]);
  });

  it('keeps an entry set with a shorter ttl fresh only that long', async () => {
    const cache = new ModelCache({ storage: 'memory', ttl: 10_000 });
    await cache.set([model], { ttl: 1000 });

    vi.advanceTimersByTime(500);
    expect(await cache.get()).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(await cache.get()).toBeNull();
  });

  it('never keeps an entry longer than its own ttl', async () => {
    const cache = new ModelCache({ storage: 'memory', ttl: 1000 });
    await cache.set([model], { ttl: 60_000 });

    vi.advanceTimersByTime(2000);
    expect(await cache.get()).toBeNull();
  });
});

describe('ModelCache in a file', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'models-cache-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('serves the next process what this one stored, until it is cleared', async () => {
    const options = { storage: 'file', filePath: join(dir, 'new', 'dir', 'models.json') } as const;
    const cache = new ModelCache(options);
    await cache.set([model]);

    expect(await new ModelCache(options).get()).toEqual([model]);

    await cache.clear();
    expect(await cache.get()).toBeNull();
    await expect(stat(options.filePath)).rejects.toThrow('ENOENT');
    await expect(cache.clear()).resolves.toBeUndefined();
  });

  it('is kept in ~/.cogitator unless told otherwise', async () => {
    home.dir = dir;
    expect(homedir()).toBe(dir);

    await new ModelCache({ storage: 'file' }).set([model]);

    const file = join(dir, '.cogitator', 'models-cache.json');
    expect(JSON.parse(await readFile(file, 'utf-8'))).toMatchObject({
      models: [model],
      version: CACHE_VERSION,
    });
  });

  it.each([
    ['an empty file', ''],
    ['broken JSON', '{"models": ['],
    ['another version', { models: [model], version: '0.9.0' }],
    ['a malformed model', { models: [{ id: 'broken-model' }], version: CACHE_VERSION }],
  ])('reads %s as no cache', async (_name, content) => {
    const filePath = join(dir, 'models.json');
    await writeFile(
      filePath,
      typeof content === 'string' ? content : JSON.stringify({ ...content, timestamp: Date.now() })
    );
    const cache = new ModelCache({ storage: 'file', filePath });

    expect(await cache.get()).toBeNull();
    expect(await cache.getStale()).toBeNull();
  });

  it('keeps serving from memory when the file cannot be written', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const occupied = join(dir, 'file');
    await writeFile(occupied, 'not a directory');
    const cache = new ModelCache({ storage: 'file', filePath: join(occupied, 'models.json') });

    await cache.set([model]);

    expect(await cache.get()).toEqual([model]);
    expect(warn).toHaveBeenCalled();
    expect(await readFile(occupied, 'utf-8')).toBe('not a directory');
  });
});
