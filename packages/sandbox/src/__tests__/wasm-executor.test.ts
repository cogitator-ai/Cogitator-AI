import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WasmSandboxExecutor } from '../executors/wasm';
import type { SandboxConfig, SandboxExecutionRequest } from '@cogitator-ai/types';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@extism/extism', () => {
  const mockCall = vi.fn();
  const mockClose = vi.fn().mockResolvedValue(undefined);

  const createPlugin = vi.fn().mockResolvedValue({
    call: mockCall,
    close: mockClose,
  });

  return {
    default: createPlugin,
    __mockCall: mockCall,
    __mockClose: mockClose,
    __mockCreatePlugin: createPlugin,
  };
});

/** The smallest valid module: the preamble and nothing else. */
const EMPTY_MODULE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

const fetchModule = vi.fn(async (_url: string) => new Response(EMPTY_MODULE));

async function getMocks() {
  const mod = await import('@extism/extism');
  return {
    mockCreatePlugin: (mod as Record<string, unknown>).__mockCreatePlugin as ReturnType<
      typeof vi.fn
    >,
    mockCall: (mod as Record<string, unknown>).__mockCall as ReturnType<typeof vi.fn>,
    mockClose: (mod as Record<string, unknown>).__mockClose as ReturnType<typeof vi.fn>,
  };
}

describe('WasmSandboxExecutor', () => {
  let executor: WasmSandboxExecutor;

  const defaultConfig: SandboxConfig = {
    type: 'wasm',
    wasmModule: 'https://example.com/module.wasm',
  };

  beforeEach(async () => {
    const { mockCreatePlugin, mockCall, mockClose } = await getMocks();
    mockCreatePlugin.mockClear();
    mockCall.mockClear();
    mockClose.mockClear();

    mockCreatePlugin.mockResolvedValue({
      call: mockCall,
      close: mockClose,
    });

    fetchModule.mockClear();
    vi.stubGlobal('fetch', fetchModule);
    executor = new WasmSandboxExecutor();
  });

  afterEach(async () => {
    await executor.disconnect();
    vi.unstubAllGlobals();
  });

  describe('module loading', () => {
    it('fails the execution when the module cannot be fetched', async () => {
      await executor.connect();
      fetchModule.mockResolvedValueOnce(new Response('gone', { status: 404 }));

      const result = await executor.execute({ command: ['test'] }, defaultConfig);

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toContain('HTTP 404');
    });

    describe('from the application', () => {
      let app: string;
      const MODULE_BYTES = new Uint8Array([...EMPTY_MODULE, 0x00, 0x01, 0x00]);

      beforeEach(async () => {
        app = await mkdtemp(join(tmpdir(), 'wasm-app-'));
        const pkg = join(app, 'node_modules', '@acme', 'wasm-mods');
        await mkdir(join(pkg, 'dist', 'wasm'), { recursive: true });
        await writeFile(
          join(pkg, 'package.json'),
          JSON.stringify({ name: '@acme/wasm-mods', exports: { './wasm/*': './dist/wasm/*' } })
        );
        await writeFile(join(pkg, 'dist', 'wasm', 'calc.wasm'), MODULE_BYTES);
        await writeFile(join(app, 'local.wasm'), MODULE_BYTES);
        vi.spyOn(process, 'cwd').mockReturnValue(app);
      });

      afterEach(async () => {
        vi.restoreAllMocks();
        await rm(app, { recursive: true, force: true });
      });

      async function loadedBytes(wasmModule: string) {
        await executor.connect();
        const { mockCreatePlugin, mockCall } = await getMocks();
        mockCall.mockResolvedValue(new TextEncoder().encode('ok'));
        const result = await executor.execute({ command: [] }, { type: 'wasm', wasmModule });
        return { result, manifest: mockCreatePlugin.mock.calls.at(-1)?.[0] };
      }

      it('resolves a package specifier from the working directory', async () => {
        const { result, manifest } = await loadedBytes('@acme/wasm-mods/wasm/calc.wasm');

        expect(result.success).toBe(true);
        expect(manifest.wasm[0].data).toEqual(MODULE_BYTES);
      });

      it('resolves a relative path from the working directory', async () => {
        const { result, manifest } = await loadedBytes('./local.wasm');

        expect(result.success).toBe(true);
        expect(manifest.wasm[0].data).toEqual(MODULE_BYTES);
      });

      it('names the module and the directory when nothing matches', async () => {
        const { result } = await loadedBytes('@acme/wasm-mods/wasm/missing.wasm');

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toContain('WASM module not found');
          expect(result.error).toContain(app);
        }
      });
    });
  });

  /** Runs a module that answers `output` and returns what the executor made of it */
  async function run(
    output: string,
    request: Partial<SandboxExecutionRequest> = {},
    config: Partial<SandboxConfig> = {},
    on = executor
  ) {
    await on.connect();
    const { mockCall } = await getMocks();
    mockCall.mockResolvedValueOnce(new TextEncoder().encode(output));
    const result = await on.execute(
      { command: ['test'], ...request },
      { ...defaultConfig, ...config }
    );
    if (!result.success) throw new Error(result.error);
    return result.data;
  }

  describe('execute', () => {
    it('refuses to run before it is connected and without a module', async () => {
      expect(await executor.execute({ command: ['test'] }, defaultConfig)).toEqual({
        success: false,
        error: 'WASM executor not connected',
      });
      await executor.connect();
      expect(await executor.execute({ command: ['test'] }, { type: 'wasm' })).toEqual({
        success: false,
        error: 'No WASM module specified in config',
      });
    });

    it.each([
      [
        '{"stdout":"out","stderr":"err","exitCode":3}',
        { stdout: 'out', stderr: 'err', exitCode: 3 },
      ],
      ['{"result":42}', { stdout: '{"result":42}', stderr: '', exitCode: 0 }],
      ['{"stdout":1,"stderr":2,"exitCode":"3"}', { stderr: '', exitCode: 0 }],
      ['[1]', { stdout: '[1]', stderr: '', exitCode: 0 }],
      ['null', { stdout: 'null', stderr: '', exitCode: 0 }],
      ['plain output', { stdout: 'plain output', stderr: '', exitCode: 0 }],
      ['', { stdout: '', stderr: '', exitCode: 0 }],
    ])('reads the output %s', async (output, expected) => {
      expect(await run(output)).toMatchObject({ ...expected, timedOut: false });
    });

    it('marks output cut at the output limit as truncated', async () => {
      const long = await run('x'.repeat(60_000));
      expect(long.truncated).toBe(true);
      expect(long.stdout.length).toBe(50_000);
      expect((await run('x'.repeat(50_000))).truncated).toBeUndefined();
      const noisy = await run(JSON.stringify({ stdout: '', stderr: 'x'.repeat(60_000) }));
      expect(noisy.stderr.length).toBe(50_000);
    });

    it.each([
      [new Error('plugin crash'), 'plugin crash'],
      [{ message: 'from the worker' }, 'from the worker'],
      [{ code: 7 }, '{"code":7}'],
      ['text', 'text'],
    ])('reports what a call threw as a failed command: %s', async (thrown, stderr) => {
      await executor.connect();
      const { mockCall } = await getMocks();
      mockCall.mockRejectedValueOnce(thrown);
      expect(await executor.execute({ command: ['test'] }, defaultConfig)).toMatchObject({
        success: true,
        data: { stdout: '', stderr, exitCode: 1, timedOut: false },
      });
    });

    it('gives the module stdin, or else the command with its directory and variables', async () => {
      const { mockCall } = await getMocks();
      await run('ok', { stdin: 'my input data' });
      await run('ok', { command: ['a', 'b'] }, { wasmFunction: 'customFn' });
      await run('ok', { command: ['a'], cwd: '/tmp', env: { A: '1' } });
      expect(mockCall.mock.calls).toEqual([
        ['run', 'my input data'],
        ['customFn', JSON.stringify({ command: ['a', 'b'], cwd: '/workspace', env: {} })],
        ['run', JSON.stringify({ command: ['a'], cwd: '/tmp', env: { A: '1' } })],
      ]);
    });

    it('caps the memory at 256 pages unless told otherwise', async () => {
      await run('ok');
      const { mockCreatePlugin } = await getMocks();
      expect(mockCreatePlugin).toHaveBeenCalledWith(
        expect.objectContaining({ memory: { maxPages: 256 } }),
        expect.any(Object)
      );
    });

    it('lets a module reach the allowed hosts only, and none without a network', async () => {
      const hostsFor = async (network?: SandboxConfig['network']) => {
        const { mockCreatePlugin } = await getMocks();
        mockCreatePlugin.mockClear();
        await run('ok', {}, { network });
        await executor.disconnect();
        return mockCreatePlugin.mock.calls.map(([, given]) => given);
      };
      const options = { useWasi: false, runInWorker: true };
      const allowedHosts = ['b.example', 'a.example'];
      expect(await hostsFor()).toEqual([{ ...options, allowedHosts: [] }]);
      expect(await hostsFor({ allowedHosts })).toEqual([
        { ...options, allowedHosts: ['a.example', 'b.example'] },
      ]);
      expect(await hostsFor({ mode: 'none', allowedHosts })).toEqual([
        { ...options, allowedHosts: [] },
      ]);
    });

    it('ends a call that takes too long and closes its plugin', async () => {
      await executor.connect();
      const { mockCall, mockClose, mockCreatePlugin } = await getMocks();
      mockCall.mockImplementationOnce(() => new Promise(() => undefined));
      expect(
        await executor.execute({ command: ['slow'], timeout: 20 }, defaultConfig)
      ).toMatchObject({
        success: true,
        data: { stderr: 'Execution timed out', exitCode: 124, timedOut: true },
      });
      expect(mockClose).toHaveBeenCalledTimes(1);
      await run('ok');
      expect(mockCreatePlugin).toHaveBeenCalledTimes(2);
    });
  });

  describe('plugin cache', () => {
    const plugins: { url: string; close: ReturnType<typeof vi.fn> }[] = [];
    const module = (name: string) => ({ wasmModule: `https://example.com/${name}.wasm` });
    const opened = () => plugins.map((plugin) => plugin.url);
    const closed = () => plugins.filter((plugin) => plugin.close.mock.calls.length > 0);

    beforeEach(async () => {
      plugins.length = 0;
      const { mockCreatePlugin, mockCall } = await getMocks();
      mockCreatePlugin.mockImplementation(async () => {
        const url = String(vi.mocked(fetch).mock.calls.at(-1)?.[0]);
        const plugin = { url: url.slice(-6, -5), call: mockCall, close: vi.fn() };
        plugins.push(plugin);
        return plugin;
      });
    });

    it('closes the plugin unused the longest when it holds more than its size', async () => {
      const small = new WasmSandboxExecutor({ wasm: { cacheSize: 2 } });
      for (const name of ['a', 'b', 'a', 'c', 'a', 'b']) await run('ok', {}, module(name), small);
      expect(opened()).toEqual(['a', 'b', 'c', 'b']);
      expect(closed().map((plugin) => plugin.url)).toEqual(['b', 'c']);
      await small.disconnect();
      expect(closed()).toHaveLength(4);
    });

    it('keeps no plugin with a cache size of 0', async () => {
      const none = new WasmSandboxExecutor({ wasm: { cacheSize: 0 } });
      await run('ok', {}, module('a'), none);
      expect(closed()).toHaveLength(1);
    });

    it('goes on when a plugin cannot be closed', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const none = new WasmSandboxExecutor({ wasm: { cacheSize: 0 } });
      const { mockCreatePlugin, mockCall } = await getMocks();
      const close = vi.fn(async () => {
        throw new Error('worker gone');
      });
      mockCreatePlugin.mockResolvedValueOnce({ call: mockCall, close });
      expect((await run('ok', {}, module('a'), none)).stdout).toBe('ok');
      expect(close).toHaveBeenCalled();
      vi.mocked(console.warn).mockRestore();
    });
  });
});
