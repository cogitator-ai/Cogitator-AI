import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, Socket, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planProject, writeFiles, type ProjectSpecInput } from 'create-cogitator-app';
import {
  canConnect,
  endpointOf,
  installedVersion,
  loadProjectEnv,
  requiredVariables,
  runDoctor,
  satisfiesMinimum,
} from '../utils/doctor.js';
import { doctorCommand, formatChecks } from '../commands/doctor.js';

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await Promise.all(servers.splice(0).map((server) => new Promise((r) => server.close(r))));
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

async function project(spec: Partial<ProjectSpecInput> = {}): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cogitator-doctor-'));
  dirs.push(dir);
  await writeFiles(
    dir,
    planProject({
      name: 'doctor-test',
      app: 'script',
      memory: 'none',
      provider: 'openai',
      model: 'gpt-6.1-sol',
      packageManager: 'pnpm',
      ...spec,
    }).files
  );
  return dir;
}

function installFake(dir: string, name: string, version: string): void {
  const pkgDir = join(dir, 'node_modules', name);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version }));
}

const PROJECT_PACKAGES = ['core', 'config', 'cli', 'test-utils'];

function installAll(dir: string): void {
  for (const name of PROJECT_PACKAGES) installFake(dir, `@cogitator-ai/${name}`, '1.0.0');
}

function listen(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((socket) => socket.end());
    servers.push(server);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, port: typeof address === 'object' && address ? address.port : 0 });
    });
  });
}

describe('doctor helpers', () => {
  it('compares versions against a minimum', () => {
    expect(satisfiesMinimum('v22.23.1', '>=22.12.0')).toBe(true);
    expect(satisfiesMinimum('v22.11.9', '>=22.12.0')).toBe(false);
    expect(satisfiesMinimum('v24.0.0', '>=22.12.0')).toBe(true);
  });

  it('reads the required variables from .env.example', async () => {
    const dir = await project();
    expect(requiredVariables(dir)).toEqual(['OPENAI_API_KEY']);
  });

  it('parses service endpoints with default ports', () => {
    expect(endpointOf('redis://cache:6380', 6379)).toEqual({ host: 'cache', port: 6380 });
    expect(endpointOf('postgresql://u:p@db/app', 5432)).toEqual({ host: 'db', port: 5432 });
    expect(endpointOf('not a url', 1)).toBeUndefined();
  });

  it('fills the environment from .env without overriding the shell', async () => {
    const dir = await project();
    writeFileSync(join(dir, '.env'), 'OPENAI_API_KEY=from-file\nEXTRA=1\n');
    const env: Record<string, string | undefined> = { OPENAI_API_KEY: 'from-shell' };
    loadProjectEnv(dir, env);
    expect(env).toEqual({ OPENAI_API_KEY: 'from-shell', EXTRA: '1' });
  });
});

describe('runDoctor', () => {
  it('reports a project that is not installed and has no key', async () => {
    const dir = await project();
    const checks = await runDoctor({
      projectDir: dir,
      env: {},
      nodeVersion: 'v22.23.1',
      probe: false,
    });

    expect(checks.map((c) => [c.id, c.status])).toEqual([
      ['node', 'pass'],
      ['packages', 'fail'],
      ['config', 'pass'],
      ['env', 'fail'],
    ]);
    expect(checks.find((c) => c.id === 'env')?.detail).toBe('missing OPENAI_API_KEY');
    expect(formatChecks(checks)).toContain('2 problems to fix');
  });

  it('passes an installed project with a working key', async () => {
    const dir = await project();
    installAll(dir);
    const fetcher = vi.fn(async () => new Response('{"data":[]}', { status: 200 }));

    const checks = await runDoctor({
      projectDir: dir,
      env: { OPENAI_API_KEY: 'sk-test' },
      nodeVersion: 'v24.1.0',
      probe: true,
      fetch: fetcher,
    });

    expect(checks.every((c) => c.status === 'pass')).toBe(true);
    expect(checks.find((c) => c.id === 'model')?.detail).toBe('OPENAI_API_KEY works');
    const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.stringify(init.headers)).toContain('Bearer sk-test');
  });

  it('fails on a rejected key and points at where to get a new one', async () => {
    const dir = await project();
    const checks = await runDoctor({
      projectDir: dir,
      env: { OPENAI_API_KEY: 'sk-wrong' },
      nodeVersion: 'v24.1.0',
      probe: true,
      fetch: async () => new Response('unauthorized', { status: 401 }),
    });
    const model = checks.find((c) => c.id === 'model');
    expect(model?.status).toBe('fail');
    expect(model?.fix).toContain('platform.openai.com');
  });

  it.each([
    ['anthropic', 'claude-sonnet-5-5', {}, 'fail'],
    ['anthropic', 'claude-sonnet-5-5', { ANTHROPIC_API_KEY: 'key' }, 'warn'],
    ['google', 'gemini-2.5-flash', { GEMINI_API_KEY: 'key' }, 'warn'],
  ] as const)(
    'does not call the model of %s ready without a key it could check: %s, %j',
    async (provider, model, env, status) => {
      const dir = await project({ provider, model });
      const checks = await runDoctor({
        projectDir: dir,
        env,
        nodeVersion: 'v24.1.0',
        probe: true,
        fetch: async () => new Response('overloaded', { status: 503 }),
      });
      expect(checks.find((c) => c.id === 'model')?.status).toBe(status);
    }
  );

  it('asks the Ollama server of the config, with its credentials, whether the model is there', async () => {
    const dir = await project({ provider: 'ollama', model: 'llama3.2' });
    writeFileSync(
      join(dir, 'cogitator.yml'),
      [
        'llm:',
        '  defaultModel: ollama/llama3.2',
        '  providers:',
        '    ollama:',
        '      baseUrl: http://ollama.example',
        '      apiKey: config-key',
        '      headers:',
        '        X-Gateway-Key: secret',
        '        authorization: Bearer custom',
        '',
      ].join('\n')
    );
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
    vi.stubGlobal('fetch', fetchMock);
    const modelCheck = async () => {
      const checks = await runDoctor({
        projectDir: dir,
        env: {},
        nodeVersion: 'v24.1.0',
        probe: true,
      });
      return checks.find((c) => c.id === 'model');
    };
    const withModels = (...names: string[]) =>
      fetchMock.mockResolvedValueOnce(
        Response.json({ models: names.map((name) => ({ name, size: 1, modified_at: '' })) })
      );

    withModels('qwen3:8b', 'llama3.2:latest');
    expect(await modelCheck()).toMatchObject({ status: 'pass' });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://ollama.example/api/tags',
      expect.objectContaining({
        headers: { 'X-Gateway-Key': 'secret', Authorization: 'Bearer config-key' },
      })
    );

    withModels('llama3.2:1b');
    expect(await modelCheck()).toMatchObject({ status: 'fail', fix: 'ollama pull llama3.2' });

    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(await modelCheck()).toMatchObject({
      status: 'fail',
      detail: 'not reachable at http://ollama.example',
    });
  });

  it('fails on an old Node.js and on a config that does not load', async () => {
    const dir = await project();
    writeFileSync(join(dir, 'cogitator.yml'), 'llm:\n  defaultModel: 42\n');
    const checks = await runDoctor({
      projectDir: dir,
      env: { OPENAI_API_KEY: 'sk' },
      nodeVersion: 'v18.20.0',
      probe: false,
    });
    expect(checks.find((c) => c.id === 'node')).toMatchObject({ status: 'fail' });
    expect(checks.find((c) => c.id === 'config')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('defaultModel'),
    });
  });

  it('only warns about a project without Cogitator packages, config or variables', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogitator-doctor-bare-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'package.json'), '{}');
    const checks = await runDoctor({
      projectDir: dir,
      env: {},
      nodeVersion: 'v24.1.0',
      probe: true,
    });
    expect(checks.map((c) => [c.id, c.status])).toEqual([
      ['node', 'pass'],
      ['packages', 'warn'],
      ['config', 'warn'],
      ['env', 'pass'],
    ]);
    expect(formatChecks(checks)).toContain('Ready, with 2 warnings');
  });

  it('checks that the memory service answers', async () => {
    const { port } = await listen();
    const dir = await project({ memory: 'postgres' });
    const up = await runDoctor({
      projectDir: dir,
      env: {
        OPENAI_API_KEY: 'sk',
        DATABASE_URL: `postgresql://cogitator:cogitator@127.0.0.1:${port}/cogitator`,
      },
      nodeVersion: 'v24.1.0',
      probe: true,
      fetch: async () => new Response('{}', { status: 200 }),
    });
    expect(up.find((c) => c.id === 'memory')).toMatchObject({ status: 'pass' });

    const down = await runDoctor({
      projectDir: dir,
      env: {
        OPENAI_API_KEY: 'sk',
        DATABASE_URL: 'postgresql://cogitator:cogitator@127.0.0.1:1/cogitator',
      },
      nodeVersion: 'v24.1.0',
      probe: true,
      fetch: async () => new Response('{}', { status: 200 }),
    });
    expect(down.find((c) => c.id === 'memory')).toMatchObject({
      status: 'fail',
      fix: 'docker compose up -d postgres',
    });
  });

  it('fails outside a project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogitator-doctor-empty-'));
    dirs.push(dir);
    const checks = await runDoctor({
      projectDir: dir,
      env: {},
      nodeVersion: 'v24.1.0',
      probe: false,
    });
    expect(checks).toMatchObject([{ id: 'project', status: 'fail' }]);
  });

  it('gives up on a host that never answers instead of hanging', async () => {
    const connect = vi.spyOn(Socket.prototype, 'connect').mockReturnThis();
    const started = Date.now();
    expect(await canConnect('10.255.255.1', 9, 50)).toBe(false);
    expect(connect).toHaveBeenCalledOnce();
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
  });
});

describe('cogitator doctor', () => {
  async function doctor(dir: string, ...args: string[]): Promise<Record<string, unknown>> {
    const lines: string[] = [];
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => void lines.push(String(line)));
    await doctorCommand.parseAsync(['--json', '--offline', ...args], { from: 'user' });
    return JSON.parse(lines.join('\n')) as Record<string, unknown>;
  }

  it('exits with 1 while something has to be fixed and with 0 after that', async () => {
    vi.stubEnv('OPENAI_API_KEY', undefined);
    const dir = await project();
    expect(await doctor(dir)).toMatchObject({ ok: false });
    expect(process.exitCode).toBe(1);

    installAll(dir);
    writeFileSync(join(dir, '.env'), 'OPENAI_API_KEY=sk-from-file\n');
    const report = await doctor(dir);
    expect(report).toMatchObject({ ok: true });
    expect(JSON.stringify(report)).not.toContain('sk-from-file');
    expect(process.exitCode).toBe(0);
  });
});

describe('installedVersion', () => {
  it('finds a package hoisted to a parent node_modules', () => {
    const root = mkdtempSync(join(tmpdir(), 'cogitator-doctor-hoist-'));
    dirs.push(root);
    const app = join(root, 'apps', 'bot');
    mkdirSync(app, { recursive: true });
    installFake(root, '@cogitator-ai/core', '0.34.0');
    expect(installedVersion(app, '@cogitator-ai/core')).toBe('0.34.0');
    expect(installedVersion(app, '@cogitator-ai/memory')).toBeUndefined();
  });

  it("reads a Yarn Plug'n'Play install through its API, without node_modules", () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogitator-doctor-pnp-'));
    dirs.push(dir);
    writeFileSync(
      join(dir, '.pnp.cjs'),
      `module.exports = {
        findPackageLocator: () => ({ name: 'bot', reference: 'workspace:.' }),
        getPackageInformation: () => ({
          packageDependencies: new Map([
            ['@cogitator-ai/core', 'npm:0.34.0'],
            ['@cogitator-ai/memory', ['@cogitator-ai/memory', 'virtual:abc123#npm:0.12.1']],
            ['@cogitator-ai/broken', null],
          ]),
        }),
      };\n`
    );
    expect(installedVersion(dir, '@cogitator-ai/core')).toBe('0.34.0');
    expect(installedVersion(dir, '@cogitator-ai/memory')).toBe('0.12.1');
    expect(installedVersion(dir, '@cogitator-ai/broken')).toBeUndefined();
    expect(installedVersion(dir, '@cogitator-ai/channels')).toBeUndefined();
  });
});
