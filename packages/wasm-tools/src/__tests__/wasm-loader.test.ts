import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { WasmLoader } from '../manager/wasm-loader.js';

const createPlugin = vi.hoisted(() => vi.fn());
vi.mock('@extism/extism', () => ({ default: createPlugin, createPlugin }));

const MODULE = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

describe('WasmLoader', () => {
  let dir: string;
  let loader: WasmLoader;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wasm-loader-'));
    await writeFile(join(dir, 'tool.wasm'), MODULE);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));
  beforeEach(async () => {
    createPlugin.mockReset().mockResolvedValue({ call: vi.fn() });
    loader = new WasmLoader();
    await loader.initialize();
  });

  it('throws if not initialized', async () => {
    await expect(new WasmLoader().load(join(dir, 'tool.wasm'), false)).rejects.toThrow(
      'WasmLoader not initialized'
    );
  });

  it.each([true, false])(
    'hands the bytes of a local module to a worker plugin, WASI %s',
    async (useWasi) => {
      for (const path of [
        join(dir, 'tool.wasm'),
        relative(process.cwd(), join(dir, 'tool.wasm')),
      ]) {
        await loader.load(path, useWasi);
        expect(createPlugin).toHaveBeenLastCalledWith(
          { wasm: [{ data: MODULE }] },
          { useWasi, runInWorker: true }
        );
      }
    }
  );

  it.each(['http://example.com/tool.wasm', 'https://example.com/tool.wasm'])(
    'leaves the download of %s to Extism',
    async (url) => {
      await loader.load(url, false);
      expect(createPlugin.mock.calls[0][0]).toEqual({ wasm: [{ url }] });
    }
  );

  it.each([
    ['an empty file', '', 'is empty'],
    ['a truncated header', '\0as', 'bad magic bytes'],
    ['another format', '#!/bin/sh\n', 'bad magic bytes'],
  ])('refuses %s before it reaches Extism', async (_name, content, message) => {
    const path = join(dir, 'broken.wasm');
    await writeFile(path, content);
    await expect(loader.load(path, false)).rejects.toThrow(message);
    expect(createPlugin).not.toHaveBeenCalled();
  });
});
