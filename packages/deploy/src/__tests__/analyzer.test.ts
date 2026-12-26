import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProjectAnalyzer } from '../analyzer';
import type { DeployConfig } from '@cogitator-ai/types';
import type { ProjectBuild } from '../index';

describe('ProjectAnalyzer', () => {
  const analyzer = new ProjectAnalyzer();

  it('warns on Fly about a model of a local Ollama, not about one Ollama Cloud runs', () => {
    expect(analyzer.getDeployWarnings('ollama/llama3.2:3b', 'fly')).toEqual([
      expect.stringContaining('requires local Ollama'),
    ]);
    expect(analyzer.getDeployWarnings('ollama/qwen3.5:cloud', 'fly')).toEqual([]);
    expect(analyzer.getDeployWarnings('ollama/llama3.2:3b', 'docker')).toEqual([]);
  });

  it('asks for the Ollama Cloud key for a -cloud tag, not for a name that contains it', () => {
    expect(analyzer.detectSecrets('ollama/gpt-oss:120b-cloud')).toEqual(['OLLAMA_API_KEY']);
    expect(analyzer.detectSecrets('ollama/cloud-coder:7b')).toEqual([]);
    expect(analyzer.detectSecrets('ollama/x-cloudy:7b')).toEqual([]);
  });
});

describe('ProjectAnalyzer.analyze', () => {
  let dir: string;
  const analyzer = new ProjectAnalyzer();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-analyze-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function write(file: string, content: string) {
    writeFileSync(join(dir, file), content);
  }

  const analyze = (overrides?: Partial<DeployConfig>) =>
    analyzer.analyze(dir, overrides, { env: {} });

  it('carries detected services and secrets into the deploy config', () => {
    write('package.json', JSON.stringify({ name: '@acme/My Agent' }));
    write('cogitator.yaml', 'llm:\n  defaultModel: openai/gpt-4o\nmemory:\n  adapter: postgres\n');
    const result = analyze();
    expect(result.deployConfig.services).toEqual({ redis: false, postgres: true });
    expect(result.deployConfig.secrets).toEqual(['OPENAI_API_KEY']);
    expect(result.deployConfig.image).toBe('my-agent');
  });

  it('reports invalid config files as warnings instead of silently ignoring them', () => {
    write('cogitator.yml', 'llm:\n  defaultProvider: not-a-provider\n');
    const result = analyze();
    expect(result.warnings.some((w) => w.includes('Ignoring invalid'))).toBe(true);
  });

  it('reports malformed package.json', () => {
    write('package.json', '{ nope');
    expect(analyze().warnings).toContainEqual(
      expect.stringContaining('Could not parse package.json')
    );
  });

  it('lets overrides win over detection', () => {
    write('cogitator.yml', 'llm:\n  defaultModel: openai/gpt-4o\nmemory:\n  adapter: redis\n');
    const result = analyze({
      services: { postgres: true },
      secrets: ['CUSTOM'],
      image: 'explicit',
    });
    expect(result.deployConfig).toMatchObject({
      services: { postgres: true },
      secrets: ['CUSTOM'],
      image: 'explicit',
    });
  });

  it('lets overrides win over the deploy section field by field', () => {
    write(
      'cogitator.yml',
      'deploy:\n  port: 8080\n  health:\n    path: /api/health\n    interval: 10s\n'
    );

    const result = analyze({ port: 9000, health: { interval: '1m' } });

    expect(result.deployConfig.port).toBe(9000);
    expect(result.deployConfig.health).toEqual({ path: '/api/health', interval: '1m' });
  });

  it('detects the package manager from lockfiles', () => {
    expect(analyzer.detectPackageManager(dir)).toEqual({
      packageManager: 'npm',
      hasLockfile: false,
    });
    write('package-lock.json', '{}');
    expect(analyzer.detectPackageManager(dir)).toEqual({
      packageManager: 'npm',
      hasLockfile: true,
    });
    write('yarn.lock', '');
    expect(analyzer.detectPackageManager(dir).packageManager).toBe('yarn');
    write('pnpm-lock.yaml', '');
    expect(analyzer.detectPackageManager(dir).packageManager).toBe('pnpm');
  });

  it.each<[string, Record<string, string>, string]>([
    ['packageManager yarn@1', { 'package.json': '{"packageManager":"yarn@1.22.22"}' }, 'yarn'],
    [
      'packageManager yarn@2 or later',
      { 'package.json': '{"packageManager":"yarn@2.4.3+sha224.0a"}' },
      'yarn-berry',
    ],
    ['packageManager pnpm', { 'package.json': '{"packageManager":" pnpm@10.0.0"}' }, 'pnpm'],
    [
      'packageManager yarn without a version, next to .yarnrc.yml',
      { 'package.json': '{"packageManager":"yarn"}', '.yarnrc.yml': '' },
      'yarn-berry',
    ],
    ['pnpm-workspace.yaml', { 'package.json': '{}', 'pnpm-workspace.yaml': '' }, 'pnpm'],
    [
      'a start script that runs Bun',
      { 'package.json': '{"scripts":{"start":"bun src/index.ts"}}' },
      'bun',
    ],
    [
      'the Tetsu adapter',
      { 'package.json': '{"dependencies":{"@cogitator-ai/tetsu":"^1.0.0"}}' },
      'bun',
    ],
    [
      'a start script that only names a bundle',
      { 'package.json': '{"scripts":{"start":"node bun .js"}}' },
      'npm',
    ],
  ])('detects the package manager without a lockfile from %s', (_name, files, packageManager) => {
    for (const [file, content] of Object.entries(files)) write(file, content);
    expect(analyzer.detectPackageManager(dir)).toEqual({ packageManager, hasLockfile: false });
  });

  it('finds the requireEnv calls of nested sources, not of other files or of dependencies', () => {
    write('package.json', '{}');
    for (const [file, name] of [
      ['src/index.ts', 'TOP'],
      ['src/bots/telegram/main.mts', 'NESTED'],
      ['src/notes.md', 'PROSE'],
      ['src/node_modules/dep/index.js', 'DEPENDENCY'],
    ]) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      write(file, `const value = requireEnv('${name}');\n`);
    }
    expect(analyze().secrets).toEqual(['NESTED', 'TOP']);
  });

  it('forwards a REDIS_URL the config reads, except to the stack that runs Redis itself', () => {
    write('package.json', '{}');
    write(
      'cogitator.yml',
      'memory:\n  adapter: redis\n  redis:\n    url: ${REDIS_URL}\n    keyPrefix: ${REDIS_PREFIX}\n'
    );
    const env = { REDIS_URL: 'redis://localhost:6379', REDIS_PREFIX: 'bot' };
    const secrets = (target: 'docker' | 'fly') =>
      analyzer.analyze(dir, { target }, { env }).secrets.sort();
    expect(secrets('docker')).toEqual(['REDIS_PREFIX']);
    expect(secrets('fly')).toEqual(['REDIS_PREFIX', 'REDIS_URL']);
  });

  it.each([
    ['redis://127.0.0.2:6379', []],
    ['redis://127.0.0.1.nip.example:6379', ['REDIS_URL']],
  ])('of the REDIS_URL the project asks for, %s goes to the stack as %j', (url, secrets) => {
    write('package.json', '{}');
    write('cogitator.yml', 'memory:\n  adapter: redis\n');
    write('.env.example', 'REDIS_URL=\n');
    const env = { REDIS_URL: url };
    expect(analyzer.analyze(dir, { target: 'docker' }, { env }).secrets).toEqual(secrets);
  });

  it.each([
    ['an in-memory database', ':memory:', undefined],
    ['a database above the project', '../shared/memory.db', [{ path: '/shared' }]],
    ['an absolute path', '/var/lib/bot/memory.db', [{ path: '/var/lib/bot' }]],
    ['a Windows path', '.\\\\data\\\\memory.db', [{ path: 'data' }]],
  ])('gives %s its volume', (_name, path, volumes) => {
    write('package.json', '{}');
    write('cogitator.yml', `memory:\n  adapter: sqlite\n  sqlite:\n    path: "${path}"\n`);
    expect(analyze().deployConfig.volumes).toEqual(volumes);
  });

  it('warns about what the image leaves out only for a project that has it', () => {
    const topics = (overrides?: Partial<DeployConfig>) =>
      analyze(overrides).warnings.flatMap(
        (warning) =>
          /No "start" script|no "build" script|workspace packages|gets its own volume/.exec(
            warning
          )?.[0] ?? []
      );

    write('package.json', '{}');
    write('tsconfig.json', '{}');
    write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n');
    expect(topics({ target: 'fly', instances: 2, volumes: [{ path: 'data' }] })).toEqual([
      'No "start" script',
      'no "build" script',
      'workspace packages',
      'gets its own volume',
    ]);

    write('package.json', '{"scripts":{"start":"node dist/index.js","build":"tsc"}}');
    write('pnpm-workspace.yaml', 'allowBuilds:\n  esbuild: true\n');
    expect(topics({ target: 'fly', volumes: [{ path: 'data' }] })).toEqual([]);
  });

  it('derives the start command from package.json', () => {
    expect(analyzer.detectStartCommand({ scripts: { start: 'node dist/index.js' } }, true)).toEqual(
      ['node', 'dist/index.js']
    );
    expect(analyzer.detectStartCommand({ scripts: { start: 'tsx src/agent.ts' } }, true)).toEqual([
      'npm',
      'start',
    ]);
    expect(analyzer.detectStartCommand({ main: 'lib/main.js' }, false)).toEqual([
      'node',
      'lib/main.js',
    ]);
    expect(analyzer.detectStartCommand({}, true)).toEqual(['node', 'dist/server.js']);
    expect(
      analyzer.detectStartCommand(
        { scripts: { start: 'node --env-file-if-exists=.env dist/index.js' } },
        true
      )
    ).toEqual(['node', 'dist/index.js']);
    expect(
      analyzer.detectStartCommand(
        { scripts: { start: 'node --enable-source-maps dist/index.js' } },
        true
      )
    ).toEqual(['node', '--enable-source-maps', 'dist/index.js']);
    expect(
      analyzer.detectStartCommand({ scripts: { start: 'bun src/index.ts' } }, true, 'bun')
    ).toEqual(['bun', 'src/index.ts']);
    expect(
      analyzer.detectStartCommand({ scripts: { start: 'node dist/index.js && echo done' } }, true)
    ).toEqual(['npm', 'start']);
    for (const start of ['node $ENTRY', 'node', 'node --watch', 'node -r dotenv/config app.js']) {
      expect(analyzer.detectStartCommand({ scripts: { start } }, true)).toEqual(['npm', 'start']);
    }
    expect(
      analyzer.detectStartCommand({ scripts: { start: 'tsx src/a.ts' } }, true, 'yarn-berry')
    ).toEqual(['yarn', 'start']);
  });

  it('warns when instances > 1 is requested for docker', () => {
    const result = analyze({ target: 'docker', instances: 3 });
    expect(result.warnings.some((w) => w.includes('instances'))).toBe(true);
  });

  it('describes a project build with the ProjectBuild type exported from the package', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-build-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'tsc' } }));
      writeFileSync(join(dir, 'tsconfig.json'), '{}');
      writeFileSync(join(dir, 'pnpm-lock.yaml'), '');

      const build: ProjectBuild = new ProjectAnalyzer().detectBuild(dir);

      expect(build).toEqual({
        hasTypeScript: true,
        packageManager: 'pnpm',
        hasLockfile: true,
        hasBuildScript: true,
        startCommand: ['node', 'dist/server.js'],
        installFiles: ['pnpm-lock.yaml'],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Yarn Plug'n'Play", () => {
  function yarnProject(files: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-pnp-'));
    writeFileSync(join(dir, 'yarn.lock'), '__metadata:\n  version: 8\n');
    for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
    return dir;
  }

  it.each([
    [
      'the default linker',
      { 'package.json': '{"packageManager":"yarn@4.9.1"}' },
      { esmLoader: false },
    ],
    [
      'an ES module project',
      { 'package.json': '{"type":"module","packageManager":"yarn@4.9.1"}' },
      { esmLoader: true },
    ],
    [
      'the ESM loader turned on',
      { 'package.json': '{}', '.yarnrc.yml': 'nodeLinker: pnp\npnpEnableEsmLoader: true\n' },
      { esmLoader: true },
    ],
    [
      'node_modules',
      { 'package.json': '{}', '.yarnrc.yml': 'nodeLinker: node-modules\n' },
      undefined,
    ],
  ])('reads %s', (_, files, expected) => {
    const dir = yarnProject(files);
    try {
      expect(new ProjectAnalyzer().detectBuild(dir).plugAndPlay).toEqual(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves other package managers alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-pnp-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{}');
      writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
      expect(new ProjectAnalyzer().detectBuild(dir).plugAndPlay).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('local dependencies', () => {
  it('copies vendored packages and local links before the install', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-local-deps-'));
    try {
      mkdirSync(join(dir, 'vendor'));
      mkdirSync(join(dir, 'libs'));
      writeFileSync(join(dir, 'vendor', 'tool.tgz'), '');
      writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
      writeFileSync(
        join(dir, 'pnpm-workspace.yaml'),
        "overrides:\n  '@acme/core': 'file:vendor/core.tgz'\n"
      );
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          dependencies: { tool: 'file:vendor/tool.tgz', shared: 'link:libs/shared', zod: '^4.0.0' },
          devDependencies: { outside: 'file:../elsewhere' },
        })
      );

      const build = new ProjectAnalyzer().detectBuild(dir);
      expect(build.installFiles).toEqual(
        expect.arrayContaining(['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'vendor/', 'libs/'])
      );
      expect(build.installFiles.some((file) => file.includes('..'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
