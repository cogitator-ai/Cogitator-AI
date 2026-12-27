import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode, type PluginHostEvent, type PluginIsolationConfig } from '@cogitator-ai/types';
import { Logger, type LogEntry } from '../logger';
import { experimental_PluginHost } from '../plugins/host';
import { experimental_memorySecretStore } from '../plugins/secrets';

const usage = '{ inputTokens: 1, outputTokens: 1, totalTokens: 2 }';

/** Tools that do what a broken or hostile plugin does, in a process of its own */
const TOOLS = `
  const states = {};
  const tool = (name, execute, extra = {}) =>
    context.registerTool({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      execute,
      ...extra,
    });
  const waiting = (name) => (_args, { signal }) => {
    states[name] = 'running';
    signal.addEventListener('abort', () => { states[name] = 'cancelled'; });
    return new Promise(() => {});
  };
  tool('hang', waiting('hang'));
  tool('slow', waiting('slow'), { timeout: 40 });
  tool('state', ({ of }) => states[of] ?? 'unknown');
  tool('crash', () => { process.exit(3); });
  tool('function', () => () => 'no');
  tool('text', () => { throw 'only text'; });
  tool('flood', () => {
    console.log('x'.repeat(300_000));
    console.error('short');
    context.logger.info('y'.repeat(300_000));
    return 'done';
  });
  tool('signal', () => {
    try { return process.kill(process.ppid, 0); } catch (error) { return error.code; }
  });
  tool('details', () => {
    context.logger.info('fields', { key: 'k-7', plugin: 'other' });
    context.logger.info('list', ['a']);
    context.logger.info('long', { text: 'z'.repeat(300_000) });
    return 'done';
  });
  tool('oddities', () => {
    const cycle = { name: 'cycle' };
    cycle.self = cycle;
    for (const [message, details] of [['cycle', cycle], ['big', { size: 10n }]]) {
      process.send({ t: 'log', level: 'info', message: 'sent ' + message, details });
      context.logger.info('logged ' + message, details);
    }
    return 'done';
  });
  tool('garbage', () => {
    for (const message of [null, 'text', { t: 'nonsense' }, { t: 'register', handle: 'x' }, { t: 'log', level: 'loud', message: '' }, { t: 'result', id: 999, ok: true }, { t: 'end', id: 999 }])
      process.send(message);
    return 'still here';
  });
  tool('late', () => {
    context.registerTool({ name: 'state', description: 'twice', execute: () => 'stolen' });
    const remove = context.registerTool({ name: 'later', description: 'later', execute: () => 'late' });
    states.remove = remove;
    return 'asked';
  });
  tool('unlate', () => states.remove());
  tool('context', async ({ path, secret }) => ({
    plugin: context.plugin.name,
    isolated: context.plugin.isolated,
    frozen: Object.isFrozen(context.options),
    listed: await context.files.list(path),
    written: await context.files.writeFile(path + '/new.txt', 'by the plugin'),
    secret: await context.secret('token'),
    unknown: await context.secret(secret).catch((error) => error.message),
  }));
`;

describe('the process of an isolated plugin', () => {
  let base: string;
  let project: string;
  let logs: LogEntry[];
  let events: PluginHostEvent[];
  let host: experimental_PluginHost | undefined;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'cog-process-')));
    project = join(base, 'project');
    mkdirSync(join(project, 'open'), { recursive: true });
    logs = [];
    events = [];
  });

  afterEach(async () => {
    await host?.dispose();
    host = undefined;
    rmSync(base, { recursive: true, force: true });
  });

  /** Loads a plugin whose `activate` is `code`, `whole` being the module itself */
  const load = async (code: string, isolation: PluginIsolationConfig = {}, whole = false) => {
    const dir = join(base, 'rough');
    mkdirSync(join(dir, '.cogitator-plugin'), { recursive: true });
    writeFileSync(
      join(dir, '.cogitator-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'rough',
        main: './main.mjs',
        permissions: { allow: ['Read(./open/**)', 'Edit(./open/**)', 'Write(./open/**)'] },
        userConfig: {
          token: { type: 'string', title: 'Token', description: 'Secret', sensitive: true },
        },
      })
    );
    writeFileSync(
      join(dir, 'main.mjs'),
      whole ? code : `export default { name: 'rough', async activate(context) {${code}} };`
    );
    host = new experimental_PluginHost({
      root: project,
      logger: new Logger({ level: 'debug', output: (entry) => logs.push(entry) }),
      config: {
        dirs: [dir],
        isolation,
        onEvent: (event) => events.push(event),
        installed: { root: join(base, '.plugins') },
        secrets: experimental_memorySecretStore({
          'cogitator-plugin:rough@inline': { token: 'tok-1' },
        }),
      },
    });
    await host.load();
    return host;
  };

  const info = () => host?.get('rough@inline');
  const names = () => host?.snapshot().tools.map((tool) => tool.name) ?? [];
  const run = async (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const found = host?.snapshot().tools.find((tool) => tool.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found.execute(args, {
      agentId: 'a',
      runId: 'r',
      signal: signal ?? new AbortController().signal,
    });
  };

  it('fails the calls in flight when it dies, and takes its tools with it', async () => {
    await load(TOOLS);
    const waiting = run('hang');
    const crashed = run('crash');
    await expect(crashed).rejects.toThrow(/process of plugin rough@inline exited \(code 3\)/);
    await expect(waiting).rejects.toThrow(/exited \(code 3\)/);
    await vi.waitFor(() => expect(info()?.status).toBe('failed'), 5000);
    expect(names()).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'failed', plugin: 'rough@inline' })
    );
  });

  it('tells the plugin when a call timed out or was cancelled', async () => {
    await load(TOOLS);
    await expect(run('slow')).rejects.toMatchObject({ code: ErrorCode.TOOL_TIMEOUT });
    const controller = new AbortController();
    const hanging = run('hang', {}, controller.signal);
    await vi.waitFor(async () => expect(await run('state', { of: 'hang' })).toBe('running'), 5000);
    controller.abort(new Error('the run stopped'));
    await expect(hanging).rejects.toThrow('the run stopped');
    await vi.waitFor(async () => {
      expect(await run('state', { of: 'hang' })).toBe('cancelled');
      expect(await run('state', { of: 'slow' })).toBe('cancelled');
    }, 5000);
  });

  it('survives answers that cannot cross, and messages nobody sends', async () => {
    await load(TOOLS);
    await expect(run('function')).rejects.toThrow(/could not be cloned/);
    await expect(run('text')).rejects.toThrow('only text');
    expect(await run('garbage')).toBe('still here');
    expect(logs.filter((entry) => entry.message.includes('does not read'))).toHaveLength(5);
    expect(info()?.status).toBe('active');
  });

  it('cuts what a flooding plugin prints or logs', async () => {
    await load(TOOLS);
    expect(await run('flood')).toBe('done');
    const lines = (letter: string) =>
      logs.map((entry) => entry.message).filter((message) => message.startsWith(letter));
    await vi.waitFor(() => {
      expect(lines('x').length).toBeGreaterThan(0);
      expect(logs).toContainEqual(expect.objectContaining({ level: 'warn', message: 'short' }));
    }, 5000);
    expect(Math.max(...lines('x').map((line) => line.length))).toBe(4000);
    expect(lines('y').map((line) => line.length)).toEqual([4000]);
  });

  it('passes on what a plugin logs beside a message, within a limit and never as another plugin', async () => {
    await load(TOOLS);
    await run('details');
    const context = (message: string) => logs.find((entry) => entry.message === message)?.context;
    expect(context('fields')).toEqual({
      plugin: 'rough@inline',
      key: 'k-7',
      details: { plugin: 'other' },
    });
    expect(context('list')).toEqual({ plugin: 'rough@inline', details: ['a'] });
    expect(JSON.stringify(context('long')).length).toBeLessThan(5000);
  });

  it('may log what JSON cannot keep, without harm to the host or itself', async () => {
    await load(TOOLS);
    expect(await run('oddities')).toBe('done');
    for (const message of ['cycle', 'big']) {
      const details = (how: string) =>
        logs.find((entry) => entry.message === `${how} ${message}`)?.context?.details;
      expect(details('sent')).toBe('[not JSON]');
      expect(details('logged')).toBe('[object Object]');
    }
    expect(await run('details')).toBe('done');
  });

  it('may not signal its host', async () => {
    await load(TOOLS);
    expect(await run('signal')).toBe('ERR_ACCESS_DENIED');
  });

  it('adds and removes a tool while it runs, and refuses one that takes a name', async () => {
    await load(TOOLS);
    await run('late');
    expect(await run('later')).toBe('late');
    expect(logs.filter((entry) => entry.level === 'error').map((entry) => entry.message)).toEqual([
      expect.stringMatching(/refused: .*registered the tool state twice/),
    ]);
    expect(await run('state', { of: 'nothing' })).toBe('unknown');
    await run('unlate');
    await vi.waitFor(() => expect(names()).not.toContain('later'), 5000);
  });

  it('asks the host for files and secrets, and learns why it may not have one', async () => {
    writeFileSync(join(project, 'open', 'a.txt'), 'a');
    await load(TOOLS);
    expect(await run('context', { path: 'open', secret: 'other' })).toEqual({
      plugin: 'rough',
      isolated: true,
      frozen: true,
      listed: [expect.objectContaining({ name: 'a.txt' })],
      written: undefined,
      secret: 'tok-1',
      unknown: 'Plugin rough@inline declares no sensitive option other',
    });
    await expect(run('context', { path: '.', secret: 'token' })).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_PERMISSION_DENIED,
    });
  });

  it('holds a backend to the shape of an answer', async () => {
    await load(`
      context.registerLLMBackend({
        provider: 'odd',
        metadata: {},
        validateConfig: (config) => config.key === 'k',
        factory: () => ({
          chat: async ({ model }) =>
            model === 'good'
              ? { id: '1', content: 'fine', finishReason: 'stop', usage: ${usage} }
              : { content: 'no usage' },
          chatStream: async function* ({ model }) {
            yield { nothing: true };
            yield { id: '1', delta: { content: 'part' } };
            if (model !== 'good') throw new Error('the model went away');
          },
        }),
      });`);
    const plugin = host?.snapshot().backends.get('odd');
    const messages = [{ role: 'user' as const, content: 'hi' }];
    const backend = plugin?.factory({ key: 'k' });
    expect(await backend?.chat({ model: 'good', messages })).toMatchObject({ content: 'fine' });
    await expect(backend?.chat({ model: 'bad', messages })).rejects.toMatchObject({
      code: ErrorCode.LLM_INVALID_RESPONSE,
    });
    const read = async (model: string, signal?: AbortSignal) => {
      const parts: unknown[] = [];
      let failure: unknown;
      try {
        for await (const chunk of backend?.chatStream({ model, messages, signal }) ?? [])
          parts.push(chunk.delta.content);
      } catch (error) {
        failure = error;
      }
      return { parts, failure };
    };
    expect(await read('good')).toEqual({ parts: ['part'], failure: undefined });
    expect(await read('bad')).toEqual({
      parts: ['part'],
      failure: expect.objectContaining({ message: 'the model went away' }),
    });
    expect(await read('good', AbortSignal.abort(new Error('stopped')))).toEqual({
      parts: [],
      failure: expect.objectContaining({ message: 'stopped' }),
    });
    await expect(plugin?.factory({ key: 'x' }).chat({ model: 'good', messages })).rejects.toThrow(
      /Invalid configuration for provider 'odd'/
    );
  });

  it.each<[string, string, RegExp, boolean]>([
    ['exports nothing', 'export const x = 1;', /has no default export/, true],
    ['throws', `throw new Error('no luck');`, /failed to activate: no luck/, false],
    ['exits', 'process.exit(0);', /exited \(code 0\)/, false],
    ['registers middleware', 'context.registerMiddleware({});', /needs the host process/, false],
  ])('fails a plugin that %s while it activates', async (_name, code, message, whole) => {
    await load(code, {}, whole);
    expect(info()).toMatchObject({ status: 'failed', error: expect.stringMatching(message) });
  });

  it('gives up on a plugin that does not activate in time', async () => {
    await load('await new Promise(() => {});', { activateTimeoutMs: 300 });
    expect(info()).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/did not activate within 300 ms/),
    });
  });

  it('runs what the plugin has to undo, last first, before the process stops', async () => {
    await load(`
      context.onDispose(() => { context.logger.info('undone: first'); });
      context.onDispose(() => { throw new Error('undone: badly'); });
      context.signal.addEventListener('abort', () => context.logger.info('undone: signal'));
      return () => { context.logger.info('undone: last'); };`);
    await host?.dispose();
    expect(logs.map((entry) => entry.message).filter((text) => text.includes('undone'))).toEqual([
      'undone: signal',
      'undone: last',
      'A disposer failed: undone: badly',
      'undone: first',
    ]);
  });

  it('kills a plugin that does not stop when it is asked to', async () => {
    await load(`context.registerTool({
      name: 'spin',
      description: 'spin',
      parameters: { type: 'object', properties: {} },
      execute: () => { process.send({ t: 'log', level: 'info', message: 'pid ' + process.pid }, () => { const end = Date.now() + 60_000; while (Date.now() < end); }); return new Promise(() => {}); },
    });`);
    const spinning = expect(run('spin')).rejects.toThrow(/exited/);
    const pid = await vi.waitFor(() => {
      const found = logs.map((entry) => /pid (\d+)$/.exec(entry.message)?.[1]).find(Boolean);
      expect(found).toBeDefined();
      return Number(found);
    }, 5000);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const disposed = host?.dispose();
      await vi.advanceTimersByTimeAsync(10_000);
      await disposed;
    } finally {
      vi.useRealTimers();
    }
    await spinning;
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 5000);
  });
});
