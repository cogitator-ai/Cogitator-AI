import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { interpolateEnv, interpolateEnvString, loadYamlConfig } from '../loaders/yaml';

describe('loadYamlConfig', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cfg-yaml-'));
    path = join(dir, 'config.yaml');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('throws when an explicit file is not found', () => {
    expect(() => loadYamlConfig(path)).toThrow('Config file not found');
  });

  it('reads an empty file as no config', () => {
    writeFileSync(path, '');
    expect(loadYamlConfig(path)).toBeNull();
  });

  it('substitutes ${VAR} references in YAML values', () => {
    writeFileSync(
      path,
      'llm:\n  providers:\n    openai:\n      apiKey: ${TEST_OPENAI_KEY}\n      baseUrl: ${TEST_BASE:-https://api.openai.com/v1}\n'
    );
    expect(loadYamlConfig(path, { TEST_OPENAI_KEY: 'sk-123' })).toEqual({
      llm: { providers: { openai: { apiKey: 'sk-123', baseUrl: 'https://api.openai.com/v1' } } },
    });
  });

  it('rejects files whose top level is not a mapping', () => {
    writeFileSync(path, '- just\n- a list\n');
    expect(() => loadYamlConfig(path)).toThrow('must contain a mapping');
  });

  it('includes the file path in YAML syntax errors', () => {
    writeFileSync(path, 'llm: [unclosed\n');
    expect(() => loadYamlConfig(path)).toThrow(`Failed to parse config file ${path}`);
  });
});

describe('environment interpolation', () => {
  const env = { EMPTY: '', SET: 'x' };

  it.each([
    ['${MISSING:-d}', 'd'],
    ['${EMPTY:-d}', 'd'],
    ['${EMPTY-d}', ''],
    ['${MISSING-d}', 'd'],
    ['${SET}/${MISSING}', 'x/'],
    ['price: $$5 ${SET}', 'price: $5 x'],
    ['$HOME stays', '$HOME stays'],
    ['${SET ${SET}', '${SET x'],
    ['${SET} ${SET:-never closed', 'x ${SET:-never closed'],
  ])('reads %s as %j', (value, expected) => {
    expect(interpolateEnvString(value, env)).toBe(expected);
  });

  it('interpolates nested arrays and leaves non-strings untouched', () => {
    const date = new Date(0);
    expect(interpolateEnv({ a: ['${X}', 1, true, null], d: date }, { X: 'y' })).toEqual({
      a: ['y', 1, true, null],
      d: date,
    });
  });
});
