import { describe, it, expect, vi, afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployCommand } from '../commands/deploy.js';
import { CommandError, UsageError } from '../utils/cli.js';
import { fakeDocker, type FakeDocker } from './helpers/fake-docker.js';

let tools: string;
let docker: FakeDocker;
let dir: string;
let printed: string[];

const CHANGES = /^(build|push|compose .* (up|down))( |$)/;
const changes = () =>
  docker
    .calls()
    .map((call) => call.args)
    .filter((args) => CHANGES.test(args));
const json = () => JSON.parse(printed.join('\n')) as Record<string, unknown>;
const compose = (rest: string) =>
  `compose -p acme-api -f ${join(dir, '.cogitator', 'docker-compose.prod.yml')} ${rest}`;

/** Runs `cogitator deploy ...`, passing the time a deploy watches the container it started. */
async function deploy(...args: string[]): Promise<void> {
  const command = deployCommand.parseAsync(args, { from: 'user' });
  command.catch(() => undefined);
  await vi.runAllTimersAsync();
  await command;
}

beforeAll(() => {
  tools = mkdtempSync(join(tmpdir(), 'cli-deploy-tools-'));
  docker = fakeDocker(tools);
});

afterAll(() => rmSync(tools, { recursive: true, force: true }));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cli-deploy-run-')));
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'acme-api',
      scripts: { start: 'node server.js' },
      dependencies: { '@cogitator-ai/express': '^1.0.0' },
    })
  );
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  writeFileSync(join(dir, 'cogitator.yml'), 'deploy:\n  port: 4100\n  secrets: [ACME_KEY]\n');
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('COGITATOR_DEPLOY_')) vi.stubEnv(key, undefined);
  }
  vi.stubEnv('ACME_KEY', 'secret-value');
  docker.reset();
  docker.install();
  docker.answer('compose * ps -q -a app', 'c0ffee');
  docker.answer('inspect', 'running 0 0');
  printed = [];
  const print = (...args: unknown[]) => void printed.push(args.map(String).join(' '));
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.spyOn(console, 'log').mockImplementation(print);
  vi.spyOn(console, 'error').mockImplementation(print);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('cogitator deploy', () => {
  it('changes nothing in a dry run and says what it would do', async () => {
    await deploy('--dry-run', '--json');

    expect(json()).toMatchObject({
      ok: true,
      dryRun: true,
      target: 'docker',
      configPath: join(dir, 'cogitator.yml'),
      config: { port: 4100 },
      services: { redis: false, postgres: false, ollama: false, provisioned: true },
      secrets: ['ACME_KEY'],
      preflight: { passed: true },
    });
    expect(printed.join('\n')).not.toContain('secret-value');
    expect(process.exitCode).toBeUndefined();

    printed.length = 0;
    await deploy('--dry-run');
    expect(printed.join('\n')).toContain('no changes made');
    expect(printed.join('\n')).toContain('ACME_KEY');
    expect(changes()).toEqual([]);
    expect(existsSync(join(dir, '.cogitator'))).toBe(false);
  });

  it('plans the config file it is given, with the flags over it, or nothing at all', async () => {
    writeFileSync(
      join(dir, 'staging.yml'),
      'deploy:\n  port: 4200\n  image: acme:staging\n  registry: ghcr.io/old\n  secrets: []\n'
    );
    await deploy('-c', 'staging.yml', '--registry', 'ghcr.io/acme', '--dry-run', '--json');
    expect(json()).toMatchObject({
      configPath: join(dir, 'staging.yml'),
      config: { port: 4200, image: 'acme:staging', registry: 'ghcr.io/acme' },
      secrets: [],
    });

    await expect(deploy('-c', 'missing.yml')).rejects.toThrow('Config file not found');
    expect(changes()).toEqual([]);
  });

  it('deploys nothing when a preflight check fails, and exits with 1', async () => {
    vi.stubEnv('ACME_KEY', undefined);

    const failure = await deploy().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CommandError);
    expect(failure).toMatchObject({ hints: [expect.stringContaining('ACME_KEY')] });

    printed.length = 0;
    await deploy('--json');
    expect(json()).toMatchObject({ ok: false, dryRun: false, preflight: { passed: false } });
    expect(process.exitCode).toBe(1);
    expect(changes()).toEqual([]);
  });

  it('builds and starts the project and says where it answers', async () => {
    await deploy('--json');

    expect(json()).toMatchObject({
      ok: true,
      dryRun: false,
      url: 'http://localhost:4100',
      endpoints: { api: 'http://localhost:4100' },
    });
    expect(changes()).toEqual([expect.stringMatching(/^build /), compose('up -d --no-build')]);
  });

  it('pushes the image to the registry, unless told not to', async () => {
    writeFileSync(
      join(tools, 'config.json'),
      JSON.stringify({ auths: { 'ghcr.io': { auth: 'x' } } })
    );
    vi.stubEnv('DOCKER_CONFIG', tools);

    await deploy('--registry', 'ghcr.io/acme');
    expect(changes().filter((args) => args.startsWith('push'))).toEqual([
      expect.stringMatching(/^push ghcr\.io\/acme\/acme-api/),
    ]);

    docker.reset();
    docker.answer('compose * ps -q -a app', 'c0ffee');
    docker.answer('inspect', 'running 0 0');
    await deploy('--registry', 'ghcr.io/acme', '--no-push');
    expect(changes()).toHaveLength(2);
    expect(changes().filter((args) => args.startsWith('push'))).toEqual([]);
  });

  it('fails with what Docker said when the deployment does not start', async () => {
    docker.fail('compose * up', 'port 4100 is already allocated');
    await expect(deploy()).rejects.toThrow('port 4100 is already allocated');
    expect(printed.join('\n')).not.toContain('Deployed successfully');
  });

  it('says whether the deployment runs', async () => {
    await deploy('status', '--json');
    expect(json()).toMatchObject({ ok: true, target: 'docker', running: false });

    mkdirSync(join(dir, '.cogitator'));
    writeFileSync(join(dir, '.cogitator', 'docker-compose.prod.yml'), 'services: {}\n');
    docker.answer('compose * ps --services', 'app');
    printed.length = 0;
    await deploy('status', '--json');
    expect(json()).toMatchObject({ running: true, instances: 1, url: 'http://localhost:4100' });
  });

  it('tears down the deployment of this project only, and fails when that fails', async () => {
    mkdirSync(join(dir, '.cogitator'));
    writeFileSync(join(dir, '.cogitator', 'docker-compose.prod.yml'), 'services: {}\n');

    await deploy('destroy', '--json');
    expect(json()).toEqual({ ok: true, target: 'docker', destroyed: true });
    expect(changes()).toEqual([compose('down')]);

    docker.fail('compose * down', 'permission denied');
    printed.length = 0;
    await expect(deploy('destroy', '--json')).rejects.toThrow('permission denied');
    expect(printed).toEqual([]);
  });

  it('refuses a target, an action or an argument it does not know before it runs anything', async () => {
    await expect(deploy('--target', 'heroku')).rejects.toBeInstanceOf(UsageError);
    await expect(deploy('destroy', '--target', 'heroku')).rejects.toBeInstanceOf(UsageError);
    await expect(deploy('remove')).rejects.toBeInstanceOf(UsageError);
    await expect(deploy('destroy', 'redis')).rejects.toThrow('Unexpected argument: "redis"');
    await expect(deploy('destroy', '--follow')).rejects.toThrow('--follow does not apply');
    await expect(deploy('--config', 'nope.yml')).rejects.toThrow('Config file not found');
    expect(docker.calls()).toEqual([]);
  });
});
