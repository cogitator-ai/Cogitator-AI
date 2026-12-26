import { describe, it, expect, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  enclosingWorkspace,
  hashContent,
  installDependencies,
  LOCK_PATH,
  readLock,
  scaffold,
} from '../kit/scaffold.js';
import type { ProjectSpecInput } from '../kit/spec.js';

const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cca-scaffold-'));
  roots.push(root);
  return root;
}

const spec: ProjectSpecInput = {
  name: 'demo',
  preset: 'basic',
  app: 'script',
  memory: 'none',
  provider: 'openai',
  model: 'gpt-6.1-sol',
  packageManager: 'pnpm',
};

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('scaffold', () => {
  it('writes the planned files, a private .env and a lock of what it generated', async () => {
    const directory = join(tempRoot(), 'demo');
    const result = await scaffold(spec, {
      directory,
      secrets: { OPENAI_API_KEY: 'sk-test' },
      install: false,
      git: false,
    });

    for (const file of result.files) expect(existsSync(join(directory, file)), file).toBe(true);
    expect(readFileSync(join(directory, '.env'), 'utf-8')).toBe('OPENAI_API_KEY=sk-test\n');
    expect(statSync(join(directory, '.env')).mode & 0o777).toBe(0o600);
    expect(result.install).toEqual({ status: 'skipped', reason: 'install was turned off' });
    expect(result.format.status).toBe('skipped');

    const lock = readLock(directory);
    expect(lock?.files['src/index.ts']).toBe(
      hashContent(readFileSync(join(directory, 'src/index.ts'), 'utf-8'))
    );
    expect(lock?.files['.env']).toBeUndefined();
    expect(Object.keys(lock?.files ?? {})).not.toContain(LOCK_PATH);
  });

  it('reports its steps to the logger it is given and returns them structured', async () => {
    const lines: string[] = [];
    const log = {
      start: (message: string) => lines.push(`start ${message}`),
      done: (message: string) => lines.push(`done ${message}`),
      fail: (message: string) => lines.push(`fail ${message}`),
      warn: (message: string) => lines.push(`warn ${message}`),
    };
    const result = await scaffold(spec, {
      directory: join(tempRoot(), 'demo'),
      install: false,
      git: false,
      log,
    });
    expect(lines).toEqual([
      'start Writing project files',
      `done Wrote ${result.files.length} files`,
    ]);
    expect(result.plan.dependencies['@cogitator-ai/core']).toMatch(/^\^/);
    expect(result.git).toEqual({ status: 'skipped', reason: 'git was turned off' });
  });

  it('records the spec and the command to recreate it in package.json', async () => {
    const directory = join(tempRoot(), 'demo');
    await scaffold(spec, { directory, install: false, git: false });
    const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf-8')) as {
      cogitator: { spec: { preset: string }; command: string; generator: string };
    };
    expect(pkg.cogitator.spec.preset).toBe('basic');
    expect(pkg.cogitator.command).toMatch(/^npx create-cogitator-app@\S+ demo --preset basic /);
    expect(pkg.cogitator.generator).toMatch(/^create-cogitator-app@/);
  });

  it('refuses a directory that is not empty, before writing anything', async () => {
    const directory = join(tempRoot(), 'taken');
    mkdirSync(directory);
    writeFileSync(join(directory, 'notes.txt'), 'mine');
    await expect(scaffold(spec, { directory, install: false, git: false })).rejects.toThrow(
      'already exists and is not empty'
    );
    expect(existsSync(join(directory, 'package.json'))).toBe(false);
  });

  it('refuses an invalid spec before touching the disk', async () => {
    const directory = join(tempRoot(), 'bad');
    await expect(
      scaffold({ ...spec, app: 'server' }, { directory, install: false, git: false })
    ).rejects.toThrow('A server app needs a server framework');
    expect(existsSync(directory)).toBe(false);
  });

  it.runIf(hasGit())(
    'commits to a new repository without the secrets, and not inside an existing one',
    async () => {
      const root = tempRoot();
      const fresh = await scaffold(spec, {
        directory: join(root, 'fresh'),
        secrets: { OPENAI_API_KEY: 'sk-test' },
        install: false,
      });
      expect(fresh.git).toEqual({ status: 'done' });
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: join(root, 'fresh'), encoding: 'utf8' });
      expect(git('log', '--oneline')).toContain('initial project from create-cogitator-app');
      const committed = git('ls-files').split('\n');
      expect(committed).toContain('package.json');
      expect(committed).not.toContain('.env');

      const nested = await scaffold(spec, {
        directory: join(root, 'fresh', 'packages', 'inner'),
        install: false,
      });
      expect(nested.git.status).toBe('skipped');
      if (nested.git.status === 'skipped')
        expect(nested.git.reason).toContain('inside the git repository');
    }
  );

  it('notices a workspace it is created in', () => {
    const root = tempRoot();
    writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
    expect(enclosingWorkspace(join(root, 'apps', 'bot'))).toBe(root);
    expect(enclosingWorkspace(join(tempRoot(), 'alone'))).toBeUndefined();

    const npm = tempRoot();
    mkdirSync(join(npm, 'apps'));
    writeFileSync(join(npm, 'apps', 'package.json'), '{}');
    writeFileSync(join(npm, 'package.json'), JSON.stringify({ workspaces: ['apps/*'] }));
    expect(enclosingWorkspace(join(npm, 'apps', 'bot'))).toBe(npm);
  });

  it('refuses a lock it cannot trust to tell which files were edited', () => {
    const directory = tempRoot();
    expect(readLock(directory)).toBeUndefined();
    mkdirSync(join(directory, '.cogitator'));
    for (const broken of ['null', '{}', '{"files":null}']) {
      writeFileSync(join(directory, LOCK_PATH), broken);
      expect(() => readLock(directory), broken).toThrow('is not a scaffold lock');
    }
  });

  it('reports an install that cannot run instead of throwing', async () => {
    const directory = join(tempRoot(), 'demo');
    const path = process.env.PATH;
    process.env.PATH = tempRoot();
    vi.stubEnv('npm_execpath', undefined);
    try {
      const result = await scaffold(spec, { directory, git: false, install: true });
      expect(result.install.status).toBe('failed');
      if (result.install.status === 'failed') {
        expect(result.install.error.message).toBe(
          'pnpm is not installed, install it or pick another one with --pm'
        );
      }
      expect(existsSync(join(directory, 'package.json'))).toBe(true);
    } finally {
      process.env.PATH = path;
    }
  });

  it('installs with the package manager that launched it, also one that is not on PATH', async () => {
    const bin = tempRoot();
    const launcher = join(bin, 'pnpm.cjs');
    writeFileSync(
      launcher,
      "require('node:fs').writeFileSync('installed-with', process.argv.slice(2).join(' '));\n"
    );
    const directory = tempRoot();
    const path = process.env.PATH;
    process.env.PATH = tempRoot();
    vi.stubEnv('npm_execpath', launcher);
    vi.stubEnv('npm_config_user_agent', 'pnpm/11.0.0 npm/? node/v24.0.0 linux x64');
    try {
      expect(await installDependencies(directory, 'pnpm', false)).toEqual({ status: 'done' });
      expect(readFileSync(join(directory, 'installed-with'), 'utf-8')).toBe('install');
    } finally {
      process.env.PATH = path;
    }
  });

  it.runIf(process.platform !== 'win32').each([
    ['formats what it wrote and locks the formatted files', 0, 'done'],
    ['keeps the project and says so when the formatter fails', 1, 'failed'],
  ])('%s', async (_case, code, status) => {
    const launcher = join(tempRoot(), 'pnpm.cjs');
    const biome = `#!/bin/sh\necho "// $*" >> src/index.ts\necho "line too long"\nexit ${code}\n`;
    writeFileSync(
      launcher,
      `const fs = require('node:fs');
fs.mkdirSync('node_modules/.bin', { recursive: true });
fs.writeFileSync('node_modules/.bin/biome', ${JSON.stringify(biome)}, { mode: 0o755 });
`
    );
    vi.stubEnv('npm_execpath', launcher);
    vi.stubEnv('npm_config_user_agent', 'pnpm/11.0.0 npm/? node/v24.0.0 linux x64');
    const directory = join(tempRoot(), 'demo');

    const result = await scaffold(spec, { directory, git: false });

    expect(result.install).toEqual({ status: 'done' });
    expect(result.format.status).toBe(status);
    if (result.format.status === 'failed') {
      expect(result.format.error.message).toContain('line too long');
    }
    const index = readFileSync(join(directory, 'src/index.ts'), 'utf-8');
    expect(index).toMatch(/\/\/ check --write .*\.\n$/);
    expect(readLock(directory)?.files['src/index.ts']).toBe(hashContent(index));
  });

  it('reports the code and the output of an install that fails', async () => {
    const launcher = join(tempRoot(), 'pnpm.cjs');
    writeFileSync(
      launcher,
      "console.error('ERR_PNPM_NO_MATCHING_VERSION  No matching version'); process.exit(7);\n"
    );
    vi.stubEnv('npm_execpath', launcher);
    vi.stubEnv('npm_config_user_agent', 'pnpm/11.0.0 npm/? node/v24.0.0 linux x64');
    expect(await installDependencies(tempRoot(), 'pnpm', false)).toMatchObject({
      status: 'failed',
      error: {
        code: 'ERR_PNPM_NO_MATCHING_VERSION',
        message: expect.stringMatching(/pnpm install exited with 7:[\s\S]*No matching version/),
      },
    });
  });

  it('lets Yarn write the lockfile even under CI, where Yarn 2 and later refuse to', async () => {
    const launcher = join(tempRoot(), 'yarn.cjs');
    writeFileSync(
      launcher,
      "require('node:fs').writeFileSync('immutable', String(process.env.YARN_ENABLE_IMMUTABLE_INSTALLS));\n"
    );
    const directory = tempRoot();
    vi.stubEnv('CI', 'true');
    vi.stubEnv('npm_execpath', launcher);
    vi.stubEnv('npm_config_user_agent', 'yarn/4.18.1 npm/? node/v24.0.0 linux x64');
    expect(await installDependencies(directory, 'yarn', false)).toEqual({ status: 'done' });
    expect(readFileSync(join(directory, 'immutable'), 'utf-8')).toBe('false');
  });
});
