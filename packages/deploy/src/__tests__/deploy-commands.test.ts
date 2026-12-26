import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeployConfig, GeneratedArtifacts } from '@cogitator-ai/types';
import { Deployer } from '../deployer';
import { DockerProvider } from '../providers/docker';
import { FlyProvider } from '../providers/fly';
import { FakeCli, type FakeAnswer } from './helpers/fake-cli';

const SECRET = 'sk-live-0123456789';
const artifacts: GeneratedArtifacts = {
  files: [{ path: 'docker-compose.prod.yml', content: 'services: {}\n' }],
  outputDir: '.cogitator',
};

describe.skipIf(process.platform === 'win32')('commands a deployment runs', () => {
  let dir: string;
  const cli = new FakeCli();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-commands-'));
    cli.reset();
    vi.stubEnv('PATH', cli.path);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  afterAll(() => rmSync(cli.root, { recursive: true, force: true }));

  const composeFile = () => join(dir, '.cogitator', 'docker-compose.prod.yml');
  const compose = (...args: string[]) =>
    ['docker', 'compose', '-p', 'bot', '-f', composeFile(), ...args].join(' ');

  function docker(answers: readonly FakeAnswer[] = []) {
    cli.install('docker', [
      ...answers,
      { match: `compose -p bot -f ${composeFile()} ps -q`, output: 'c0ffee\n' },
      { match: 'inspect', output: 'running 0 0\n' },
    ]);
  }

  function project() {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'bot', dependencies: { '@cogitator-ai/express': '^1.0.0' } })
    );
    writeFileSync(
      join(dir, 'cogitator.yml'),
      'deploy:\n  registry: ghcr.io/acme\n  secrets: [OPENAI_API_KEY]\n'
    );
    writeFileSync(join(dir, '.env'), `OPENAI_API_KEY=${SECRET}\n`);
  }

  function deployedCompose() {
    mkdirSync(join(dir, '.cogitator'));
    writeFileSync(composeFile(), 'services: {}\n');
  }

  describe('Deployer.deploy', () => {
    const mutating = /^docker (?:build |push |compose -p)/;

    it('changes nothing in a dry run: no file written, no image built', async () => {
      project();
      docker();
      const before = readdirSync(dir).sort();

      const result = await new Deployer().deploy({
        projectDir: dir,
        target: 'docker',
        dryRun: true,
        noPush: true,
      });

      expect(result).toEqual({ success: true, url: '(dry run)' });
      expect(readdirSync(dir).sort()).toEqual(before);
      expect(cli.lines().filter((line) => mutating.test(line))).toEqual([]);
    });

    it('stops at a failed preflight and names only the checks that failed', async () => {
      project();
      docker([{ match: 'info', error: 'Cannot connect to the Docker daemon' }]);

      const result = await new Deployer().deploy({
        projectDir: dir,
        target: 'docker',
        noPush: true,
      });

      expect(result.success).toBe(false);
      expect(result.error?.split('\n').slice(1)).toEqual([
        '  - Docker daemon is not running (Start Docker Desktop or run: sudo systemctl start docker)',
      ]);
      expect(cli.lines().filter((line) => mutating.test(line))).toEqual([]);
      expect(existsSync(join(dir, '.cogitator'))).toBe(false);
    });

    it('takes the secrets from the environment it is given, not from the one it runs in', async () => {
      project();
      rmSync(join(dir, '.env'));
      cli.install('flyctl');
      const env = { OPENAI_API_KEY: SECRET };
      expect(await new Deployer().deploy({ projectDir: dir, target: 'fly', env })).toMatchObject({
        success: true,
      });
      expect(cli.recorded().map((call) => call.stdin)).toContain(`OPENAI_API_KEY=${SECRET}`);

      cli.reset();
      docker();
      const plan = { projectDir: dir, target: 'docker' as const, noPush: true, env };
      expect((await new Deployer().plan(plan)).preflight.passed).toBe(true);
      const provider = new DockerProvider({ startupCheckMs: 0 });
      await provider.deploy({ image: 'bot' }, artifacts, dir, env);
      const up = cli.recorded().find((call) => call.args.includes('up'));
      expect(up?.env).toMatchObject({ OPENAI_API_KEY: SECRET, PATH: cli.path });
    });

    it.each(['docker', 'fly'] as const)(
      'takes nothing down on %s when the config that names it cannot be read',
      async (target) => {
        project();
        deployedCompose();
        docker();
        cli.install('flyctl');
        writeFileSync(join(dir, 'cogitator.yml'), 'deploy:\n  app: acme-prod\nllm: [\n');
        await expect(new Deployer().destroy(target, {}, dir)).rejects.toThrow();
        expect(cli.lines()).toEqual([]);
      }
    );

    it('drops the registry with noPush and keeps it without', async () => {
      project();
      docker();
      const deployer = new Deployer();
      const options = { projectDir: dir, target: 'docker' };

      expect((await deployer.plan({ ...options, noPush: true })).config.registry).toBeUndefined();
      expect((await deployer.plan(options)).config.registry).toBe('ghcr.io/acme');
    });
  });

  describe('docker', () => {
    const provider = new DockerProvider({ startupCheckMs: 0 });
    const config: DeployConfig = {
      kind: 'worker',
      image: 'bot',
      registry: 'ghcr.io/acme',
      secrets: ['OPENAI_API_KEY'],
    };

    it('builds, pushes and starts in order, with secrets in the environment of compose only', async () => {
      project();
      docker();

      expect(await provider.deploy(config, artifacts, dir)).toEqual({ success: true });

      const lines = cli.lines();
      expect(lines.slice(0, 3)).toEqual([
        `docker build -f ${join(dir, '.cogitator', 'Dockerfile')} -t ghcr.io/acme/bot:latest ${dir}`,
        'docker push ghcr.io/acme/bot:latest',
        compose('up', '-d', '--no-build'),
      ]);
      expect(lines.join('\n')).not.toContain(SECRET);
      expect(cli.recorded()[2].env.OPENAI_API_KEY).toBe(SECRET);
      expect(readFileSync(composeFile(), 'utf-8')).not.toContain(SECRET);
    });

    it('pushes nothing without a registry', async () => {
      docker();
      await provider.deploy({ ...config, registry: undefined }, artifacts, dir);
      expect(cli.lines().some((line) => line.startsWith('docker push'))).toBe(false);
    });

    it('starts nothing when the push is refused', async () => {
      docker([{ match: 'push', error: 'denied: permission_denied' }]);

      expect(await provider.deploy(config, artifacts, dir)).toEqual({
        success: false,
        error: 'Docker push failed: denied: permission_denied',
      });
      expect(cli.lines().at(-1)).toBe('docker push ghcr.io/acme/bot:latest');
    });

    it('fails when compose created no app container', async () => {
      docker([{ match: `compose -p bot -f ${composeFile()} ps -q`, output: '\n' }]);
      const result = await provider.deploy(config, artifacts, dir);
      expect(result).toEqual({
        success: false,
        error: 'The app container was not created by docker compose up',
      });
    });

    it('fails a deploy whose container dies while its start is watched', async () => {
      docker([
        { match: 'inspect', output: 'running 0 0\n', then: 'exited 0 137\n' },
        { match: `compose -p bot -f ${composeFile()} logs`, output: 'out of memory\n' },
      ]);

      vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
      const deploying = new DockerProvider().deploy(config, artifacts, dir);
      await vi.advanceTimersByTimeAsync(1_000);
      vi.useRealTimers();
      const result = await deploying;

      expect(result.success).toBe(false);
      expect(result.error).toBe(
        'The app container is exited (exit code 137, 0 restarts) right after starting.\nLast log lines:\nout of memory'
      );
    });

    it('fails a deploy whose container runs again after a restart', async () => {
      docker([{ match: 'inspect', output: 'running 2 0\n' }]);
      const result = await provider.deploy(config, artifacts, dir);
      expect(result.error).toContain('2 restarts');
    });

    it('reports the state of the app service, not of the services next to it', async () => {
      deployedCompose();
      const server: DeployConfig = { image: 'bot', port: 8080 };
      docker([{ match: 'compose', output: 'redis\napp\n', then: 'redis\n' }]);

      expect(await provider.status(server, dir)).toEqual({
        running: true,
        instances: 1,
        url: 'http://localhost:8080',
      });
      expect(await provider.status(server, dir)).toEqual({ running: false, instances: 0 });
      expect(cli.lines()[0]).toBe(compose('ps', '--services', '--filter', 'status=running'));
    });

    it('gives a running worker no URL and reports a failed lookup as not running', async () => {
      deployedCompose();
      docker([{ match: 'compose', output: 'app\n' }]);
      expect((await provider.status({ kind: 'worker', image: 'bot' }, dir)).url).toBeUndefined();

      docker([{ match: 'compose', error: 'no daemon' }]);
      expect(await provider.status({ image: 'bot' }, dir)).toEqual({ running: false });
    });

    it('takes down only the compose project of the app and keeps its volumes', async () => {
      deployedCompose();
      docker();
      await provider.destroy({ image: 'bot' }, dir);
      expect(cli.lines()).toEqual([compose('down')]);
    });

    it('reports a teardown that failed', async () => {
      deployedCompose();
      docker([{ match: 'compose', error: 'network has active endpoints' }]);
      await expect(provider.destroy({ image: 'bot' }, dir)).rejects.toThrow(
        'docker compose down failed: network has active endpoints'
      );
    });
  });

  describe('fly', () => {
    const provider = new FlyProvider();
    const config: DeployConfig = {
      kind: 'worker',
      app: 'acme-bot',
      secrets: ['OPENAI_API_KEY'],
      volumes: [{ path: 'data' }],
      instances: 2,
    };
    const absent: FakeAnswer = { match: 'status', error: 'Could not find App' };

    it('stages the secrets through stdin before the deploy, never as arguments', async () => {
      project();
      cli.install('flyctl');

      expect(await provider.deploy(config, artifacts, dir)).toEqual({ success: true });

      const lines = cli.lines();
      const staged = lines.indexOf('flyctl secrets import --app acme-bot --stage');
      expect(cli.recorded()[staged].stdin).toBe(`OPENAI_API_KEY=${SECRET}`);
      expect(staged).toBeLessThan(lines.findIndex((line) => line.startsWith('flyctl deploy')));
      expect(lines.join('\n')).not.toContain(SECRET);
      expect(lines.at(-1)).toBe('flyctl scale count 2 --app acme-bot --yes');
    });

    it('imports nothing and scales nothing for one instance without secrets', async () => {
      cli.install('flyctl');
      await provider.deploy({ kind: 'worker', app: 'acme-bot' }, artifacts, dir);
      expect(cli.lines().map((line) => line.split(' ')[1])).toEqual(['status', 'deploy']);
    });

    it('refuses a secret of several lines before anything is deployed', async () => {
      writeFileSync(join(dir, '.env'), 'OPENAI_API_KEY="line one\nline two"\n');
      vi.stubEnv('OPENAI_API_KEY', 'line one\nline two');
      cli.install('flyctl');

      const result = await provider.deploy(config, artifacts, dir);

      expect(result.success).toBe(false);
      expect(result.error).toContain('OPENAI_API_KEY');
      expect(result.error).not.toContain('line one');
      expect(cli.lines()).toEqual(['flyctl status --app acme-bot --json']);
    });

    it.each<[string, FakeAnswer[], string]>([
      ['apps create', [absent], 'Failed to create Fly app "acme-bot": refused'],
      ['secrets import', [], 'Failed to import Fly secrets: refused'],
      ['volumes list', [], 'Failed to list Fly volumes: refused'],
      ['volumes create', [], 'Failed to create Fly volume "data": refused'],
      ['deploy', [], 'Fly deploy failed: refused'],
      ['scale count', [], 'Fly scale failed: refused'],
    ])('stops at a refused "%s"', async (step, answers, error) => {
      project();
      cli.install('flyctl', [...answers, { match: step, error: 'refused' }]);

      expect(await provider.deploy(config, artifacts, dir)).toEqual({ success: false, error });
      expect(cli.lines().at(-1)).toMatch(new RegExp(`^flyctl ${step}`));
    });

    it('answers with the public endpoints of a server', async () => {
      cli.install('flyctl');
      const result = await provider.deploy(
        { kind: 'server', app: 'acme-bot', health: { path: '/ready' } },
        artifacts,
        dir
      );
      expect(result).toEqual({
        success: true,
        url: 'https://acme-bot.fly.dev',
        endpoints: {
          api: 'https://acme-bot.fly.dev',
          a2a: 'https://acme-bot.fly.dev/.well-known/agent.json',
          health: 'https://acme-bot.fly.dev/ready',
        },
      });
    });

    it.each([
      [
        'counts the started machines',
        {
          Deployed: true,
          Hostname: 'acme-bot.fly.dev',
          Machines: [{ state: 'started' }, { state: 'stopped' }, null],
        },
        { running: true, url: 'https://acme-bot.fly.dev', instances: 1 },
      ],
      [
        'runs with a started machine before Fly marks the app deployed',
        { Deployed: false, Machines: [{ state: 'started' }] },
        { running: true, instances: 1 },
      ],
      [
        'is down with every machine stopped',
        { Deployed: false, Machines: [{ state: 'stopped' }] },
        { running: false, instances: 0 },
      ],
      ['is deployed without a machine list', { Deployed: true }, { running: true }],
      ['is down for an answer of another shape', [], { running: false }],
    ])('status %s', async (_name, answer, expected) => {
      cli.install('flyctl', [{ match: 'status', output: JSON.stringify(answer) }]);
      expect(await provider.status({ app: 'acme-bot' }, dir)).toEqual(expected);
    });

    it('is not running when flyctl fails or answers no JSON', async () => {
      cli.install('flyctl', [absent]);
      expect(await provider.status({ app: 'acme-bot' }, dir)).toEqual({ running: false });
      cli.install('flyctl', [{ match: 'status', output: 'Update available' }]);
      expect(await provider.status({ app: 'acme-bot' }, dir)).toEqual({ running: false });
    });

    it('destroys the app of the project alone and reports a refusal', async () => {
      cli.install('flyctl');
      await provider.destroy({ app: 'acme-bot', image: 'other' }, dir);
      expect(cli.lines()).toEqual(['flyctl apps destroy acme-bot --yes']);

      cli.install('flyctl', [{ match: 'apps destroy', error: 'not authorized' }]);
      await expect(provider.destroy({ app: 'acme-bot' }, dir)).rejects.toThrow(
        'Failed to destroy Fly app "acme-bot": not authorized'
      );
    });

    it('does not destroy an app name flyctl would take for a flag', async () => {
      cli.install('flyctl');
      await expect(new FlyProvider().destroy({ app: '--help' }, dir)).rejects.toThrow(
        '"--help" is not a valid Fly app name'
      );
      expect(cli.lines()).toEqual([]);
    });

    it('creates a volume only when flyctl says there is none', async () => {
      const deploy = async (output: string) => {
        cli.reset();
        cli.install('flyctl', [{ match: 'volumes list', output }]);
        const config: DeployConfig = { kind: 'worker', app: 'bot', volumes: [{ path: 'data' }] };
        const { success } = await new FlyProvider().deploy(config, artifacts, dir);
        return [success, cli.lines().some((line) => line.startsWith('flyctl volumes create'))];
      };
      expect(await deploy('[]')).toEqual([true, true]);
      expect(await deploy('null')).toEqual([true, true]);
      expect(await deploy('[{"name":"data"}]')).toEqual([true, false]);
      expect(await deploy('Warning: update\n[{"name":"data"}]')).toEqual([false, false]);
    });

    it('refuses to read the logs of an app name flyctl would take for a flag', () => {
      cli.install('flyctl');
      expect(() => provider.logsCommand({ app: '--config' }, dir)).toThrow(/not a valid Fly app/);
    });
  });
});
