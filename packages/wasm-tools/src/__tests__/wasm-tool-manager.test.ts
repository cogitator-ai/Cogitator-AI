import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtismPlugin, PluginOutput } from '../manager/types.js';
import { FileWatcher } from '../manager/file-watcher.js';
import { WasmToolManager } from '../manager/wasm-tool-manager.js';

class FakePlugin implements ExtismPlugin {
  closed = false;
  answer: () => Promise<PluginOutput | null>;

  constructor(readonly path: string) {
    this.answer = async () => this.output(JSON.stringify({ from: path }));
  }

  output(text: string): PluginOutput {
    return { text: () => text, bytes: () => new TextEncoder().encode(text) };
  }

  call = vi.fn((_name: string, _input: string | Uint8Array) => this.answer());

  async close(): Promise<void> {
    this.closed = true;
  }
}

const loader = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('../manager/wasm-loader.js', () => ({
  WasmLoader: class {
    initialize = async () => undefined;
    load = loader.load;
  },
}));

const never = () => new Promise<PluginOutput | null>(() => undefined);

describe('WasmToolManager', () => {
  let manager: WasmToolManager;
  let plugins: FakePlugin[];

  beforeEach(() => {
    plugins = [];
    loader.load.mockReset().mockImplementation(async (path: string) => {
      const plugin = new FakePlugin(path);
      plugins.push(plugin);
      return plugin;
    });
    manager = new WasmToolManager({ timeout: 5_000 });
  });
  afterEach(() => manager.close());

  describe('loaded modules', () => {
    it('makes a tool of each module, named after its file', async () => {
      const calc = await manager.load('./calc.wasm');
      await manager.load('./hash.wasm');

      expect(manager.getTools().map((tool) => tool.name)).toEqual(['calc', 'hash']);
      expect(manager.getTool('calc')).toBe(calc);
      expect(manager.getTool('missing')).toBeUndefined();
      expect(manager.getModules().map((module) => module.path)).toEqual([
        './calc.wasm',
        './hash.wasm',
      ]);
      expect(calc.toJSON()).toMatchObject({ name: 'calc', parameters: { type: 'object' } });
    });

    it('closes the plugin a newer load of the same name replaces', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await manager.load('./a/calc.wasm');
      const tool = await manager.load('./b/calc.wasm');

      expect(plugins.map((plugin) => plugin.closed)).toEqual([true, false]);
      expect(manager.getTools()).toHaveLength(1);
      expect(await tool.execute({}, undefined as never)).toEqual({ from: './b/calc.wasm' });
      expect(console.warn).toHaveBeenCalledTimes(1);
      vi.mocked(console.warn).mockRestore();
    });

    it('loads one name at a time, so overlapping loads leak no plugin', async () => {
      await Promise.all([1, 2, 3].map(() => manager.load('./calc.wasm')));
      expect(plugins.map((plugin) => plugin.closed)).toEqual([true, true, false]);
      expect(manager.getModule('calc')?.plugin).toBe(plugins[2]);
    });

    it('loads a module again after a failed attempt', async () => {
      loader.load.mockRejectedValueOnce(new Error('bad magic bytes'));
      await expect(manager.load('./calc.wasm')).rejects.toThrow('bad magic bytes');
      expect(manager.getTools()).toEqual([]);
      await expect(manager.load('./calc.wasm')).resolves.toMatchObject({ name: 'calc' });
    });
  });

  describe('tool execution', () => {
    it('passes the parameters as JSON and parses the answer', async () => {
      const tool = await manager.load('./calc.wasm');
      expect(await tool.execute({ expression: '2+2' }, undefined as never)).toEqual({
        from: './calc.wasm',
      });
      expect(plugins[0].call).toHaveBeenCalledWith('run', '{"expression":"2+2"}');
    });

    it('returns text that is not JSON as it is and fails without output', async () => {
      const tool = await manager.load('./calc.wasm');
      plugins[0].answer = async () => plugins[0].output('plain');
      expect(await tool.execute({}, undefined as never)).toBe('plain');
      plugins[0].answer = async () => null;
      await expect(tool.execute({}, undefined as never)).rejects.toThrow('returned no output');
    });

    it('keeps the plugin after an error of its own', async () => {
      const tool = await manager.load('./calc.wasm');
      plugins[0].answer = async () => {
        throw new Error('trap');
      };
      await expect(tool.execute({}, undefined as never)).rejects.toThrow('trap');
      expect(plugins).toHaveLength(1);
      expect(plugins[0].closed).toBe(false);
    });

    it('fails for a tool whose module was unloaded', async () => {
      const tool = await manager.load('./calc.wasm');
      await manager.close();
      await expect(tool.execute({}, undefined as never)).rejects.toThrow('calc not loaded');
    });
  });

  describe('timeouts and aborts', () => {
    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('rejects a timeout of %s', (timeout) => {
      expect(() => new WasmToolManager({ timeout })).toThrow('timeout must be a positive number');
    });

    it('times out a hung call and replaces the plugin so the tool keeps working', async () => {
      const timed = new WasmToolManager({ timeout: 20 });
      try {
        const tool = await timed.load('./hang.wasm');
        plugins[0].answer = never;

        await expect(tool.execute({}, undefined as never)).rejects.toThrow(
          'WASM tool hang timed out after 20ms'
        );
        await vi.waitFor(() => expect(timed.getModule('hang')?.plugin).toBe(plugins[1]));
        expect(plugins[0].closed).toBe(true);
        await expect(tool.execute({}, undefined as never)).resolves.toEqual({
          from: './hang.wasm',
        });
      } finally {
        await timed.close();
      }
    });

    it('aborts a running call via the tool context signal and recycles the plugin', async () => {
      const tool = await manager.load('./slow.wasm');
      plugins[0].answer = never;
      const controller = new AbortController();
      const pending = tool.execute({}, { agentId: 'a', runId: 'r', signal: controller.signal });
      controller.abort();

      await expect(pending).rejects.toThrow('WASM tool slow aborted');
      await vi.waitFor(() => expect(manager.getModule('slow')?.plugin).toBe(plugins[1]));
    });

    it('starts no call for a signal that is aborted already', async () => {
      const tool = await manager.load('./slow.wasm');
      const context = { agentId: 'a', runId: 'r', signal: AbortSignal.abort() };
      await expect(tool.execute({}, context)).rejects.toThrow('WASM tool slow aborted');
      expect(plugins[0].call).not.toHaveBeenCalled();
      expect(plugins[0].closed).toBe(false);
    });

    it('unloads the tool when the plugin of a hung call cannot be replaced', async () => {
      const tool = await manager.load('./slow.wasm');
      plugins[0].answer = never;
      loader.load.mockRejectedValueOnce(new Error('file is gone'));
      const controller = new AbortController();
      const pending = tool.execute({}, { agentId: 'a', runId: 'r', signal: controller.signal });
      controller.abort();

      await expect(pending).rejects.toThrow('aborted');
      await vi.waitFor(() => expect(manager.getTool('slow')).toBeUndefined());
    });
  });

  describe('close()', () => {
    it('closes every plugin and loads nothing more', async () => {
      await manager.load('./calc.wasm');
      await manager.load('./hash.wasm');
      await manager.close();

      expect(plugins.map((plugin) => plugin.closed)).toEqual([true, true]);
      expect(manager.getTools()).toEqual([]);
      await expect(manager.load('./calc.wasm')).rejects.toThrow('WasmToolManager is closed');
    });

    it('closes a plugin that arrives while it is closing', async () => {
      let arrive = (_plugin: FakePlugin): void => undefined;
      loader.load.mockImplementationOnce(
        () => new Promise<FakePlugin>((resolve) => (arrive = resolve))
      );
      const loading = manager.load('./calc.wasm');
      const failed = expect(loading).rejects.toThrow('WasmToolManager is closed');
      await vi.waitFor(() => expect(loader.load).toHaveBeenCalled());

      const closing = manager.close();
      const late = new FakePlugin('./calc.wasm');
      arrive(late);
      await Promise.all([failed, closing]);

      expect(late.closed).toBe(true);
      expect(manager.getTools()).toEqual([]);
    });
  });

  describe('watch()', () => {
    it('loads, reloads and unloads the modules of a folder as its files change', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'wasm-watch-'));
      const events: string[] = [];
      const seen = (event: string) => vi.waitFor(() => expect(events).toContain(event), 5_000);
      const calc = join(dir, 'calc.wasm');
      const broken = join(dir, 'broken.wasm');
      const watching = new WasmToolManager({ debounceMs: 10 });
      try {
        await writeFile(calc, 'one');
        await watching.watch(dir, {
          onLoad: (name, path) => events.push(`load ${name} ${path}`),
          onReload: (name) => events.push(`reload ${name}`),
          onUnload: (name) => events.push(`unload ${name}`),
          onError: (name, _path, error) => events.push(`error ${name} ${error.message}`),
        });
        await expect(watching.watch(dir)).rejects.toThrow('Already watching');
        await seen(`load calc ${calc}`);

        await writeFile(calc, 'version two');
        await seen('reload calc');
        expect(plugins.map((plugin) => plugin.closed)).toEqual([true, false]);

        loader.load.mockRejectedValueOnce(new Error('bad magic bytes'));
        await writeFile(broken, 'x');
        await seen('error broken bad magic bytes');
        expect(watching.getTools().map((tool) => tool.name)).toEqual(['calc']);

        await rm(calc);
        await seen('unload calc');
        expect(watching.getTools()).toEqual([]);
        expect(plugins[1].closed).toBe(true);

        const stopped = vi.spyOn(FileWatcher.prototype, 'close');
        await watching.close();
        expect(stopped).toHaveBeenCalledTimes(1);
      } finally {
        await watching.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('loads what a glob matches, and keeps a tool whose own file is still there', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'wasm-glob-'));
      const events: string[] = [];
      const seen = (event: string) => vi.waitFor(() => expect(events).toContain(event), 5_000);
      const [calc, late, other] = ['calc.wasm', 'late.wasm', 'sub/calc.wasm'].map((file) =>
        join(dir, file)
      );
      const watching = new WasmToolManager({ debounceMs: 10 });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await mkdir(join(dir, 'sub'));
        for (const file of [calc, other, join(dir, 'notes.md')]) await writeFile(file, 'x');
        await watching.watch(`${dir}/*.wasm`, {
          onLoad: (_name, path) => events.push(`load ${path}`),
          onUnload: (_name, path) => events.push(`unload ${path}`),
        });
        await seen(`load ${calc}`);
        await watching.load(other);
        await rm(calc);
        await writeFile(late, 'x');
        await seen(`load ${late}`);
        await rm(late);
        await seen(`unload ${late}`);

        expect(watching.getModules().map((mod) => mod.path)).toEqual([other]);
        expect(events).toEqual([`load ${calc}`, `load ${late}`, `unload ${late}`]);
      } finally {
        warn.mockRestore();
        await watching.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});
