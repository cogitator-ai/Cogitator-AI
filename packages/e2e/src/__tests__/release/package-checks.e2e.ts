import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec, REPO_ROOT } from '../../helpers/scaffold-harness';

const SCRIPT = join(REPO_ROOT, 'scripts', 'check-packages.ts');
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

interface FixtureFiles {
  manifest?: Record<string, unknown>;
  files?: Record<string, string>;
}

const VALID_FILES = {
  'dist/index.js': 'export const answer = 42;\n',
  'dist/index.d.ts': 'export declare const answer: number;\n',
};

function manifest(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    version: '1.0.0',
    type: 'module',
    main: './dist/index.js',
    types: './dist/index.d.ts',
    exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
    files: ['dist'],
    sideEffects: false,
    license: 'MIT',
    repository: { type: 'git', url: 'git+https://github.com/example/example.git' },
    ...overrides,
  };
}

describe('release: package checks', () => {
  let root: string;

  const fixture = (dirName: string, { manifest: pkg, files }: FixtureFiles): string => {
    const dir = join(root, dirName);
    for (const [path, content] of Object.entries(files ?? VALID_FILES)) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg ?? manifest(dirName), null, 2));
    return dir;
  };

  const check = (...dirs: string[]) => exec(TSX, [SCRIPT, ...dirs], { cwd: root });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'package-checks-'));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('passes an ESM package whose exports and types match the packed files', async () => {
    const dir = fixture('fixture-valid', {});

    const result = await check(dir);

    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('Checked 1 package(s) with publint and arethetypeswrong');
  }, 120_000);

  it('fails when an export points at a file that is not published', async () => {
    const dir = fixture('fixture-missing-types', {
      manifest: manifest('fixture-missing-types', {
        types: './dist/missing.d.ts',
        exports: { '.': { types: './dist/missing.d.ts', default: './dist/index.js' } },
      }),
    });

    const result = await check(dir);

    expect(result.code).toBe(1);
    expect(result.output).toContain('fixture-missing-types:');
    expect(result.output).toMatch(/publint FILE_DOES_NOT_EXIST/);
  }, 120_000);

  it('fails on a publint error even when the types are fine', async () => {
    const dir = fixture('fixture-missing-main', {
      manifest: manifest('fixture-missing-main', { main: './dist/missing.js' }),
    });

    const result = await check(dir);

    expect(result.code).toBe(1);
    const failures = result.output.slice(result.output.indexOf('not ready to publish'));
    expect(failures).toContain('fixture-missing-main:');
    expect(failures).toMatch(/publint FILE_DOES_NOT_EXIST/);
    expect(failures).not.toContain('arethetypeswrong:');
  }, 120_000);

  it('fails when a declaration file imports a module that does not resolve', async () => {
    const dir = fixture('fixture-broken-types', {
      manifest: manifest('fixture-broken-types'),
      files: {
        'dist/index.js': 'export const answer = 42;\n',
        'dist/index.d.ts': 'export declare const answer: import("..").Missing;\n',
      },
    });

    const result = await check(dir);

    expect(result.code).toBe(1);
    expect(result.output).toContain('fixture-broken-types:');
    expect(result.output).toContain('arethetypeswrong:');
    expect(result.output).toContain('Internal resolution error');
  }, 120_000);

  it('fails when a published file is empty', async () => {
    const dir = fixture('fixture-empty-file', {
      manifest: manifest('fixture-empty-file'),
      files: { ...VALID_FILES, 'dist/wasm/calc.wasm': '', 'dist/wasm/hash.wasm': 'compiled' },
    });

    const result = await check(dir);

    expect(result.code).toBe(1);
    expect(result.output).toContain('dist/wasm/calc.wasm is empty');
    expect(result.output).not.toContain('hash.wasm');
  }, 120_000);

  it('packs packages whose lifecycle scripts print to stdout', async () => {
    const dir = fixture('fixture-noisy-pack', {
      manifest: manifest('fixture-noisy-pack', {
        scripts: { prepack: 'echo preparing the package', postpack: 'echo packed' },
      }),
    });

    const result = await check(dir);

    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('Checked 1 package(s)');
  }, 120_000);

  it('fails for a directory named on the command line that holds no package', async () => {
    const valid = fixture('fixture-next-to-typo', {});
    const typo = join(root, 'fixture-typo');

    const result = await check(valid, typo);

    expect(result.code).toBe(1);
    expect(result.output).toContain(`No package.json in:\n- ${typo}`);
  }, 120_000);

  it('fails when every package it was given is private', async () => {
    const hidden = fixture('fixture-only-private', {
      manifest: manifest('fixture-only-private', { private: true }),
    });

    const result = await check(hidden);

    expect(result.code).toBe(1);
    expect(result.output).toContain('No public package to check');
  }, 120_000);

  it('skips private packages', async () => {
    const valid = fixture('fixture-public', {});
    const hidden = fixture('fixture-private', {
      manifest: manifest('fixture-private', { private: true, types: './dist/missing.d.ts' }),
    });

    const result = await check(valid, hidden);

    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('Checked 1 package(s)');
  }, 120_000);
});
