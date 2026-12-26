import { describe, it, expect, vi, afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkDocker, findDockerCompose, parseComposePs } from '../utils/docker.js';
import { downCommand, upCommand } from '../commands/up.js';
import { logsCommand } from '../commands/logs.js';
import { CommandError } from '../utils/cli.js';
import { fakeDocker, type FakeDocker } from './helpers/fake-docker.js';

let dir: string;
let printed: string[];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cli-docker-')));
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  printed = [];
  const print = (...args: unknown[]) => void printed.push(args.map(String).join(' '));
  vi.spyOn(console, 'log').mockImplementation(print);
  vi.spyOn(console, 'error').mockImplementation(print);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('findDockerCompose', () => {
  it.each(['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'])(
    'finds %s, here or in a directory above',
    (name) => {
      writeFileSync(join(dir, name), 'name: test');
      expect(findDockerCompose()).toBe(join(dir, name));

      const nested = join(dir, 'deep', 'nested');
      mkdirSync(nested, { recursive: true });
      vi.mocked(process.cwd).mockReturnValue(nested);
      expect(findDockerCompose()).toBe(join(dir, name));

      writeFileSync(join(dir, 'deep', 'compose.yaml'), 'name: closer');
      expect(findDockerCompose()).toBe(join(dir, 'deep', 'compose.yaml'));
    }
  );

  it('returns null when no compose file found', () => {
    expect(findDockerCompose()).toBeNull();
  });
});

describe('parseComposePs', () => {
  it('parses NDJSON output (compose >= 2.21)', () => {
    const output = [
      JSON.stringify({
        Name: 'app-redis-1',
        State: 'running',
        Status: 'Up 2 minutes',
        Health: 'healthy',
      }),
      JSON.stringify({ Name: 'app-db-1', State: 'exited', Status: 'Exited (1)', Health: '' }),
    ].join('\n');
    const services = parseComposePs(output);
    expect(services).toHaveLength(2);
    expect(services[0]).toMatchObject({ Name: 'app-redis-1', State: 'running', Health: 'healthy' });
    expect(services[1].Health).toBeUndefined();
  });

  it('parses JSON array output (older compose v2)', () => {
    const output = JSON.stringify([
      { Name: 'a', State: 'running', Status: 'Up' },
      { Service: 'b' },
      { State: 'running' },
    ]);
    expect(parseComposePs(output)).toEqual([
      { Name: 'a', State: 'running', Status: 'Up', ports: [] },
      { Name: 'b', State: 'unknown', Status: '', ports: [] },
    ]);
  });

  it('returns an empty list for empty output', () => {
    expect(parseComposePs('  \n')).toEqual([]);
  });

  it('extracts published ports and deduplicates IPv4/IPv6 bindings', () => {
    const output = JSON.stringify({
      Name: 'redis',
      State: 'running',
      Status: 'Up',
      Publishers: [
        { URL: '0.0.0.0', TargetPort: 6379, PublishedPort: 6379, Protocol: 'tcp' },
        { URL: '::', TargetPort: 6379, PublishedPort: 6379, Protocol: 'tcp' },
        { URL: '10.0.0.5', TargetPort: 80, PublishedPort: 8080, Protocol: 'tcp' },
        { URL: '', TargetPort: 9999, PublishedPort: 0, Protocol: 'tcp' },
      ],
    });
    expect(parseComposePs(output)[0].ports).toEqual(['localhost:6379→6379', '10.0.0.5:8080→80']);
  });
});

describe.skipIf(process.platform === 'win32')('the commands that drive Docker', () => {
  let docker: FakeDocker;
  let tools: string;
  const lines = () => docker.calls().map((call) => call.args);
  const up = (...args: string[]) => upCommand.parseAsync(args, { from: 'user' });
  const down = (...args: string[]) => downCommand.parseAsync(args, { from: 'user' });

  beforeAll(() => {
    tools = mkdtempSync(join(tmpdir(), 'cli-docker-tools-'));
    docker = fakeDocker(tools);
  });

  afterAll(() => rmSync(tools, { recursive: true, force: true }));

  beforeEach(() => {
    docker.reset();
    docker.install();
    writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n');
  });

  it('know whether Docker runs', () => {
    expect(checkDocker()).toBe(true);
    docker.fail('info', 'Cannot connect to the Docker daemon');
    expect(checkDocker()).toBe(false);
    vi.stubEnv('PATH', dir);
    expect(checkDocker()).toBe(false);
  });

  it('start the services of the project in the background and list them', async () => {
    const nested = join(dir, 'src');
    mkdirSync(nested);
    vi.mocked(process.cwd).mockReturnValue(nested);
    docker.answer(
      'compose ps',
      JSON.stringify([
        { Name: 'app-redis-1', State: 'running', Status: 'Up 1 second' },
        { Name: 'app-db-1', State: 'restarting', Status: 'Restarting' },
      ])
    );

    await up();

    expect(docker.calls().slice(1)).toEqual([
      { cwd: dir, args: 'compose up -d' },
      { cwd: dir, args: 'compose ps --format json' },
    ]);
    expect(printed.join('\n')).toContain('app-redis-1 - Up 1 second');
    expect(printed.join('\n')).toContain('app-db-1 - Restarting');
  });

  it('start the services with the images there are when newer ones cannot be pulled', async () => {
    docker.fail('compose pull', 'no route to registry');
    await up('--pull');
    expect(lines().slice(1, 3)).toEqual(['compose pull', 'compose up -d']);
    expect(printed.join('\n')).toContain('no route to registry');
  });

  it('fail when Docker does not run, the services do not start or there are none', async () => {
    docker.fail('compose up', 'port is already allocated');
    await expect(up()).rejects.toThrow('port is already allocated');

    docker.fail('info', 'Cannot connect to the Docker daemon');
    await expect(up()).rejects.toThrow('Docker is not installed or not running');

    rmSync(join(dir, 'compose.yaml'));
    await expect(up()).rejects.toThrow('No cogitator.yml or docker-compose.yml found');
    await expect(down()).rejects.toThrow('No docker-compose.yml found');
    expect(lines().filter((line) => line === 'compose up -d')).toHaveLength(1);
  });

  it('stop the services and delete their data only when told to', async () => {
    await down();
    await down('--volumes');
    expect(docker.calls()).toEqual([
      { cwd: dir, args: 'compose down' },
      { cwd: dir, args: 'compose down -v' },
    ]);
    docker.fail('compose down', 'permission denied');
    await expect(down()).rejects.toBeInstanceOf(CommandError);
  });

  it('show the logs of one service and end with the exit code of Docker', async () => {
    const exited = new Promise<unknown>((resolve) => {
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        resolve(code);
        return undefined as never;
      });
    });
    docker.fail('compose logs', 'no such service');

    await logsCommand.parseAsync(['postgres', '-f', '-n', '20', '-t'], { from: 'user' });

    expect(await exited).toBe(1);
    expect(docker.calls()).toEqual([{ cwd: dir, args: 'compose logs -f --tail 20 -t postgres' }]);
  });
});
