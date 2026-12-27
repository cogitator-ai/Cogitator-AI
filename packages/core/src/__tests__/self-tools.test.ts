import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSelfTools, loadCustomTools } from '../tools/self-tools';
import { createToolContext } from './helpers/tool-context';

let testDir: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'cogitator-self-tools-'));
});

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
});

const moduleOf = (name: string, execute: string, description = `Tool ${name}`) =>
  `export default { name: '${name}', description: '${description}', parameters: { type: 'object', properties: {} }, execute: ${execute} };`;

describe('createSelfTools', () => {
  let changes: number;

  beforeEach(() => {
    changes = 0;
  });

  function selfTools(toolsDir = testDir) {
    const tools = createSelfTools({ toolsDir, onToolsChanged: () => changes++ });
    return (name: string, args: Record<string, unknown>) => {
      const found = tools.find((t) => t.name === name);
      if (!found) throw new Error(`no tool ${name}`);
      return found.execute(args, createToolContext()) as Promise<Record<string, unknown>>;
    };
  }

  it('create_tool asks before it runs code of the model', () => {
    const [createTool] = createSelfTools({ toolsDir: testDir });
    expect(createTool).toMatchObject({
      name: 'create_tool',
      requiresApproval: true,
      sideEffects: ['process', 'filesystem', 'network'],
    });
  });

  it('creates, lists, runs and deletes a tool', async () => {
    const toolsDir = join(testDir, 'made', 'later');
    const call = selfTools(toolsDir);
    expect(await call('list_custom_tools', {})).toEqual({ tools: [] });

    const code = moduleOf('adder', 'async ({ a, b }) => ({ sum: a + b })');
    expect(await call('create_tool', { name: 'adder', code })).toMatchObject({
      success: true,
      path: join(toolsDir, 'adder.mjs'),
    });
    expect(readFileSync(join(toolsDir, 'adder.mjs'), 'utf8')).toBe(code);
    expect(changes).toBe(1);
    expect(await call('list_custom_tools', {})).toEqual({
      tools: [{ name: 'adder', description: 'Tool adder', file: 'adder.mjs' }],
      directory: toolsDir,
    });
    expect(await call('test_tool', { name: 'adder', params: { a: 3, b: 7 } })).toEqual({
      success: true,
      result: { sum: 10 },
      durationMs: expect.any(Number),
    });
    expect(await call('delete_tool', { name: 'adder' })).toMatchObject({ success: true });
    expect(readdirSync(toolsDir)).toEqual([]);
    expect(changes).toBe(2);
  });

  it('works for an app that does not ask about changes', async () => {
    const [create, , , remove] = createSelfTools({ toolsDir: testDir });
    const code = moduleOf('quiet', 'async () => 1');
    expect(await create.execute({ name: 'quiet', code }, createToolContext())).toMatchObject({
      success: true,
    });
    expect(await remove.execute({ name: 'quiet' }, createToolContext())).toMatchObject({
      success: true,
    });
  });

  it.each([
    ['no default export', 'export const name = 1;', 'default export'],
    ['no name', "export default { description: 'x', execute: () => 1 };", '"name"'],
    ['no description', "export default { name: 'x', execute: () => 1 };", '"description"'],
    ['no execute', "export default { name: 'x', description: 'x' };", '"execute"'],
    ['broken syntax', 'export default {{{', /syntax/i],
    ['code that throws', "throw new Error('no such luck');", 'no such luck'],
    [
      'a name LLM providers refuse',
      moduleOf('fetch.weather', 'async () => 1'),
      /"fetch\.weather" is not accepted by LLM providers.*"fetch_weather"/,
    ],
  ])('create_tool refuses a file with %s and leaves nothing behind', async (_what, code, error) => {
    const call = selfTools();
    expect(await call('create_tool', { name: 'bad', code })).toEqual({
      success: false,
      error:
        typeof error === 'string' ? expect.stringContaining(error) : expect.stringMatching(error),
    });
    expect(readdirSync(testDir)).toEqual([]);
    expect(changes).toBe(0);
  });

  it('create_tool keeps the previous version when an update fails validation', async () => {
    const call = selfTools();
    const good = moduleOf('stable', 'async () => ({ ok: true })');
    await call('create_tool', { name: 'stable', code: good });
    expect(await call('create_tool', { name: 'stable', code: 'export default {{{' })).toMatchObject(
      { success: false }
    );
    expect(readFileSync(join(testDir, 'stable.mjs'), 'utf8')).toBe(good);
    expect(readdirSync(testDir)).toEqual(['stable.mjs']);
  });

  it.each(['../escape', 'nested/tool', '.hidden', '', ' '])(
    'reaches no file by the name %j',
    async (name) => {
      const toolsDir = join(testDir, 'tools');
      mkdirSync(join(toolsDir, 'nested'), { recursive: true });
      const code = moduleOf('x', 'async () => 1');
      const outside = ['../escape', 'nested/tool', '.hidden'].map((file) =>
        join(toolsDir, `${file}.mjs`)
      );
      for (const file of outside) writeFileSync(file, code);
      const call = selfTools(toolsDir);

      const refused = { success: false, error: 'Invalid tool name' };
      expect(await call('create_tool', { name, code: `${code} ` })).toEqual(refused);
      expect(await call('test_tool', { name, params: {} })).toEqual(refused);
      expect(await call('delete_tool', { name })).toEqual(refused);
      for (const file of outside) expect(readFileSync(file, 'utf8')).toBe(code);
      expect(await call('list_custom_tools', {})).toMatchObject({ tools: [] });
    }
  );

  it('says when there is no such tool, or how it failed', async () => {
    const call = selfTools();
    expect(await call('test_tool', { name: 'nope', params: {} })).toEqual({
      success: false,
      error: expect.stringContaining('Tool "nope" not found'),
    });
    expect(await call('delete_tool', { name: 'nope' })).toEqual({
      success: false,
      error: 'Tool "nope" not found',
    });
    expect(changes).toBe(0);

    const code = moduleOf('fails', "async () => { throw new Error('out of paper'); }");
    await call('create_tool', { name: 'fails', code });
    expect(await call('test_tool', { name: 'fails', params: {} })).toEqual({
      success: false,
      error: expect.stringMatching(/out of paper[^]*fails\.mjs/),
    });
  });

  it('list_custom_tools names files that do not load, and no other files', async () => {
    writeFileSync(join(testDir, 'broken.mjs'), 'export default {{{');
    writeFileSync(join(testDir, 'nameless.mjs'), 'export default {};');
    writeFileSync(join(testDir, 'notes.txt'), 'x');
    expect(await selfTools()('list_custom_tools', {})).toMatchObject({
      tools: [
        { name: 'broken', description: '(failed to load)', file: 'broken.mjs' },
        { name: 'nameless', description: 'No description', file: 'nameless.mjs' },
      ],
    });
  });
});

describe('loadCustomTools', () => {
  it('loads what is a tool and skips the rest with a warning', async () => {
    const warnings: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((...parts) => {
      warnings.push(parts.join(' '));
    });
    const files = {
      'loaded.mjs': moduleOf('loaded', 'async () => ({ ok: true })'),
      'dotted.mjs': moduleOf('fetch.weather', 'async () => 1'),
      'limitless.mjs': moduleOf('limitless', 'async () => 1, maxResultLength: -1'),
      'shapeless.mjs': 'export default { nope: true };',
      'broken.mjs': 'export default {{{',
      '.loaded.staging-1.mjs': moduleOf('staged', 'async () => 1'),
      'readme.md': 'x',
    };
    for (const [file, code] of Object.entries(files)) writeFileSync(join(testDir, file), code);

    const loaded = await loadCustomTools(testDir);
    warn.mockRestore();

    expect(loaded.map((t) => t.name)).toEqual(['loaded']);
    expect(warnings.map((line) => /(\w+)\.mjs/.exec(line)?.[1]).sort()).toEqual([
      'broken',
      'dotted',
      'limitless',
      'shapeless',
    ]);
  });

  it('is empty where there is no directory', async () => {
    expect(await loadCustomTools(join(testDir, 'missing'))).toEqual([]);
  });
});
