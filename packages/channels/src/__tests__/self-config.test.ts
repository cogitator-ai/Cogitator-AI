import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '@cogitator-ai/types';
import { createSelfConfigTools } from '../tools/self-config';
import type { SelfConfigToolsOptions } from '../tools/self-config';

let dir: string;
let configPath: string;
let envPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'self-config-'));
  configPath = join(dir, 'cogitator.yml');
  envPath = join(dir, '.env');
  writeFileSync(configPath, JSON.stringify({ name: 'bot', llm: { model: 'm1', keys: ['a'] } }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function setup(options: Partial<SelfConfigToolsOptions> = {}) {
  const onConfigUpdated = vi.fn();
  const tools = createSelfConfigTools({
    configPath,
    parseYaml: (text) => JSON.parse(text),
    stringifyYaml: (value) => JSON.stringify(value),
    validateConfig: (value) => value,
    onConfigUpdated,
    ...options,
  });
  const call = async (name: string, params: Record<string, unknown> = {}, userId = 'owner') => {
    const context: ToolContext = {
      agentId: 'a',
      runId: 'r',
      signal: new AbortController().signal,
      userId,
      channelType: 'telegram',
    };
    const found = tools.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`No tool ${name}`);
    return (await found.execute(params, context)) as Record<string, unknown>;
  };
  return { call, onConfigUpdated };
}

const config = () => JSON.parse(readFileSync(configPath, 'utf-8')) as unknown;

describe('createSelfConfigTools', () => {
  it('lets only authorized callers use any of the tools', async () => {
    const authorize = vi.fn(({ userId }: { userId?: string }) => userId === 'owner');
    const { call, onConfigUpdated } = setup({ authorize });
    const calls: [string, Record<string, unknown>][] = [
      ['config_read', {}],
      ['config_update', { updates: { name: 'pwned' } }],
      ['env_check', { vars: ['HOME'] }],
      ['env_set', { vars: { A: 'b' } }],
    ];
    for (const [name, params] of calls) {
      expect(await call(name, params, 'mallory')).toEqual({
        success: false,
        error: expect.stringContaining('Not authorized'),
      });
    }

    expect(authorize).toHaveBeenLastCalledWith({ userId: 'mallory', channelType: 'telegram' });
    expect(config()).toMatchObject({ name: 'bot' });
    expect(existsSync(envPath)).toBe(false);
    expect(onConfigUpdated).not.toHaveBeenCalled();
    expect(await call('config_read')).toMatchObject({ config: { name: 'bot' } });
  });

  it('merges an update into the config, replacing lists and values of another kind', async () => {
    const { call, onConfigUpdated } = setup();
    const updates = {
      llm: { model: 'm2', keys: ['b'] },
      name: { first: 'x' },
      extra: { on: true },
    };
    expect(await call('config_update', { updates })).toMatchObject({ success: true });

    expect(config()).toEqual({
      name: { first: 'x' },
      llm: { model: 'm2', keys: ['b'] },
      extra: { on: true },
    });
    await call('config_update', { updates: { llm: { model: 'm3' } } });
    expect(config()).toMatchObject({ llm: { model: 'm3', keys: ['b'] } });
    await call('config_update', { updates: { llm: null } });
    expect(config()).toMatchObject({ llm: null });
    expect(onConfigUpdated).toHaveBeenCalledTimes(3);
  });

  it('starts from an empty config when the file holds none', async () => {
    writeFileSync(configPath, 'null');
    await setup().call('config_update', { updates: { name: 'new' } });
    expect(config()).toEqual({ name: 'new' });
  });

  it('does not save a config that is not valid', async () => {
    const { call, onConfigUpdated } = setup({
      validateConfig: () => {
        throw new Error('name is required');
      },
    });
    expect(await call('config_update', { updates: { name: null } })).toEqual({
      success: false,
      error: 'Validation failed: name is required',
    });
    expect(config()).toMatchObject({ name: 'bot' });
    expect(onConfigUpdated).not.toHaveBeenCalled();
  });

  it('tells which variables are set without their values', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-secret');
    vi.stubEnv('GROQ_API_KEY', '');
    const { call } = setup();
    expect(await call('env_check', { vars: ['OPENAI_API_KEY', 'GROQ_API_KEY'] })).toEqual({
      OPENAI_API_KEY: true,
      GROQ_API_KEY: false,
    });
    expect(await call('env_check', { vars: [] })).toMatchObject({
      OPENAI_API_KEY: true,
      GROQ_API_KEY: false,
    });
  });

  it('writes variables into .env, keeping the other lines', async () => {
    writeFileSync(envPath, '# keys\nexport FOO=old\n\nBAR=keep\n');
    const { call, onConfigUpdated } = setup();
    const vars = { FOO: 'new value', QUOTED: 'a"b\\c', URL: 'http://localhost:1/x' };
    expect(await call('env_set', { vars })).toMatchObject({ success: true });

    expect(readFileSync(envPath, 'utf-8')).toBe(
      '# keys\nFOO="new value"\n\nBAR=keep\nQUOTED="a\\"b\\\\c"\nURL=http://localhost:1/x\n'
    );
    expect(onConfigUpdated).toHaveBeenCalledTimes(1);
  });

  it('creates .env readable by its owner only', async () => {
    await setup().call('env_set', { vars: { SECRET: 'abc' } });
    expect(readFileSync(envPath, 'utf-8')).toBe('SECRET=abc\n');
    expect(statSync(envPath).mode & 0o077).toBe(0);
  });

  it.each([
    ['a value with a line break', { FOO: 'x\nEVIL=1' }],
    ['a name with a space', { 'A B': 'x' }],
    ['a name that sets another variable', { 'A=1\nB': 'x' }],
  ])('refuses %s and writes nothing', async (_name, vars) => {
    const { call, onConfigUpdated } = setup();
    expect(await call('env_set', { vars: { FINE: '1', ...vars } })).toMatchObject({
      success: false,
    });
    expect(existsSync(envPath)).toBe(false);
    expect(onConfigUpdated).not.toHaveBeenCalled();
  });
});
