import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { findConfig, pickOllamaModel, resolveRunModel } from '../commands/run.js';

describe('findConfig', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cli-run-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  const write = (...names: string[]) => {
    for (const name of names) writeFileSync(join(tempDir, name), '{}');
  };

  it('takes the --config path, then COGITATOR_CONFIG, then the file of the directory', () => {
    write('explicit.yml', 'env.yml', 'cogitator.yml');
    const env = { COGITATOR_CONFIG: 'env.yml' };
    expect(findConfig('explicit.yml', env, tempDir)).toBe(join(tempDir, 'explicit.yml'));
    expect(findConfig(undefined, env, tempDir)).toBe(join(tempDir, 'env.yml'));
    expect(findConfig(undefined, {}, tempDir)).toBe(join(tempDir, 'cogitator.yml'));
  });

  it('does not run on another config when the named one is missing', () => {
    write('cogitator.yml');
    expect(findConfig('missing.yml', {}, tempDir)).toBeNull();
    expect(findConfig(undefined, { COGITATOR_CONFIG: 'missing.yml' }, tempDir)).toBeNull();
  });

  it('finds each name a config goes by, YAML before JSON', () => {
    expect(findConfig(undefined, {}, tempDir)).toBeNull();
    for (const name of ['cogitator.json', '.cogitator.yml', 'cogitator.yaml', 'cogitator.yml']) {
      write(name);
      expect(findConfig(undefined, {}, tempDir)).toBe(join(tempDir, name));
    }
  });
});

describe('resolveRunModel', () => {
  it('prefers the --model flag', () => {
    expect(
      resolveRunModel(
        'openai/gpt-4o',
        { COGITATOR_MODEL: 'ollama/x' },
        { llm: { defaultModel: 'y' } }
      )
    ).toBe('openai/gpt-4o');
  });

  it('falls back to COGITATOR_MODEL, then config defaultModel', () => {
    expect(resolveRunModel(undefined, { COGITATOR_MODEL: 'ollama/x' }, {})).toBe('ollama/x');
    expect(
      resolveRunModel(undefined, {}, { llm: { defaultModel: 'google/gemini-2.5-flash' } })
    ).toBe('google/gemini-2.5-flash');
  });

  it('returns undefined when nothing is configured', () => {
    expect(resolveRunModel(undefined, {}, {})).toBeUndefined();
    expect(resolveRunModel('', { COGITATOR_MODEL: '' }, {})).toBeUndefined();
  });
});

describe('pickOllamaModel', () => {
  it.each([
    [[], null],
    [['llama3.1:8b', 'gemma3:4b', 'qwen3:8b'], 'ollama/qwen3:8b'],
    [['qwen2.5:0.5b', 'gemma3:4b'], 'ollama/gemma3:4b'],
    [['qwen2.5:0.5b', 'phi3'], 'ollama/qwen2.5:0.5b'],
  ])('of %j is %s', (names, picked) => {
    expect(pickOllamaModel(names)).toBe(picked);
  });
});
