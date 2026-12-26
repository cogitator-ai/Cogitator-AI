import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { daemonCommand } from '../commands/daemon.js';
import { BUNDLE_MARKER, isProcessAlive, readPidRecord } from '../utils/daemon.js';
import { CommandError } from '../utils/cli.js';

const realSetTimeout = globalThis.setTimeout;
const wait = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));

/** Stands in for the CLI the daemon launches: says how it was started, then runs until stopped. */
const FAKE_CLI = `
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
if (process.env.TEST_IGNORE_SIGTERM) process.on('SIGTERM', () => {});
if (process.env.TEST_SUPERVISE && process.argv[2] !== 'supervised') {
  spawn(process.execPath, [process.argv[1], 'supervised'], { stdio: 'inherit' });
}
appendFileSync(process.env.TEST_STARTS, JSON.stringify({
  pid: process.pid,
  args: process.argv.slice(2),
  daemon: process.env.COGITATOR_DAEMON,
  bridge: process.env.COGITATOR_BRIDGE_HOST,
  bridgeHome: process.env.COGITATOR_BRIDGE_HOME,
}) + '\\n');
console.log('assistant output');
setInterval(() => {}, 1000);
`;

interface Start {
  pid: number;
  args: string[];
  daemon?: string;
  bridge?: string;
  bridgeHome?: string;
}

let dir: string;
let argv: string[];

const pidFile = () => join(dir, '.cogitator', 'daemon.pid');
const starts = (): Start[] =>
  existsSync(join(dir, 'starts.log'))
    ? readFileSync(join(dir, 'starts.log'), 'utf-8')
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line) as Start)
    : [];

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await wait(10);
  }
}

/** Runs `cogitator daemon ...`, passing the pauses between its looks at a stopping process. */
async function daemon(...args: string[]): Promise<void> {
  let done = false;
  const running = daemonCommand
    .parseAsync(args, { from: 'user' })
    .then(() => undefined)
    .finally(() => (done = true));
  running.catch(() => undefined);
  while (!done) {
    await wait(20);
    await vi.advanceTimersByTimeAsync(500);
  }
  return running;
}

async function started(count: number): Promise<Start> {
  await until(() => starts().length === count, `start ${count} of the daemon`);
  return starts()[count - 1];
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cli-daemon-command-')));
  writeFileSync(join(dir, 'cli.mjs'), FAKE_CLI);
  writeFileSync(join(dir, 'cogitator.yml'), 'name: jarvis\n');
  argv = process.argv;
  process.argv = [argv[0], join(dir, 'cli.mjs')];
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.stubEnv('TEST_STARTS', join(dir, 'starts.log'));
  vi.stubEnv('COGITATOR_BRIDGE_HOME', undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  vi.useRealTimers();
  for (const { pid } of starts()) {
    if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL');
  }
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('cogitator daemon', () => {
  it('starts the assistant once in the background and stops it', async () => {
    await daemon('start');
    const { pid, args, daemon: flag, bridge } = await started(1);

    expect(args).toEqual(['up', '--config', join(dir, 'cogitator.yml')]);
    expect(flag).toBe('1');
    expect(bridge).toBeUndefined();
    expect(readPidRecord(pidFile())).toEqual({ pid, script: join(dir, 'cli.mjs') });
    await until(
      () =>
        readFileSync(join(dir, '.cogitator', 'daemon.log'), 'utf-8').includes('assistant output'),
      'the output in the log'
    );

    await daemon('start');
    expect(readPidRecord(pidFile())?.pid).toBe(pid);

    await daemon('stop');
    expect(isProcessAlive(pid)).toBe(false);
    expect(existsSync(pidFile())).toBe(false);
    expect(starts()).toHaveLength(1);
  });

  it('kills an assistant that does not stop when asked', async () => {
    vi.stubEnv('TEST_IGNORE_SIGTERM', '1');
    await daemon('start');
    const { pid } = await started(1);

    await daemon('stop');

    await until(() => !isProcessAlive(pid), 'the process to be gone');
    expect(existsSync(pidFile())).toBe(false);
  });

  it('kills the assistant too, not only the process that supervises it', async () => {
    vi.stubEnv('TEST_IGNORE_SIGTERM', '1');
    vi.stubEnv('TEST_SUPERVISE', '1');
    await daemon('start');
    await started(2);

    await daemon('stop');

    await until(() => starts().every(({ pid }) => !isProcessAlive(pid)), 'both to be gone');
  });

  it('restarts with the config it was started with, until told another', async () => {
    writeFileSync(join(dir, 'other.yml'), 'name: friday\n');
    const configOf = async (count: number) => (await started(count)).args.at(-1);

    await daemon('start', '--config', 'other.yml');
    expect(await configOf(1)).toBe(join(dir, 'other.yml'));
    await daemon('restart');
    expect(await configOf(2)).toBe(join(dir, 'other.yml'));
    await daemon('restart', '--config', 'cogitator.yml');
    expect(await configOf(3)).toBe(join(dir, 'cogitator.yml'));
  });

  it('restarts it, and leaves it running when there is nothing to start instead', async () => {
    await daemon('start');
    const first = await started(1);
    await daemon('restart');
    const second = await started(2);
    expect(isProcessAlive(first.pid)).toBe(false);
    expect(readPidRecord(pidFile())?.pid).toBe(second.pid);

    rmSync(join(dir, 'cogitator.yml'));
    await expect(daemon('restart')).rejects.toThrow('Nothing to run');
    expect(isProcessAlive(second.pid)).toBe(true);
    expect(readPidRecord(pidFile())?.pid).toBe(second.pid);
  });

  it('hosts the bridge of the same folder again after a restart, until told not to', async () => {
    vi.stubEnv('COGITATOR_BRIDGE_HOME', 'my-bridge');
    await daemon('start', '--bridge');
    const hosted = { bridge: '1', bridgeHome: expect.stringMatching(/^\/.*\/my-bridge$/) };
    expect(await started(1)).toMatchObject(hosted);

    vi.stubEnv('COGITATOR_BRIDGE_HOME', undefined);
    await daemon('restart');
    expect(await started(2)).toMatchObject(hosted);

    await daemon('restart', '--no-bridge');
    expect((await started(3)).bridge).toBeUndefined();
  });

  it('refuses to host the bridge in a bundle, which has no bridge to host', async () => {
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'cogitator.mjs'), `// ${BUNDLE_MARKER}\n${FAKE_CLI}`);

    await expect(daemon('start', '--bridge')).rejects.toBeInstanceOf(CommandError);

    expect(existsSync(pidFile())).toBe(false);
    expect(starts()).toEqual([]);
  });

  it('forgets a daemon that is gone when asked for its status', async () => {
    await daemon('start');
    const { pid } = await started(1);
    await daemon('status');
    expect(existsSync(pidFile())).toBe(true);

    process.kill(pid, 'SIGKILL');
    await until(() => !isProcessAlive(pid), 'the process to be gone');
    await daemon('status');
    expect(existsSync(pidFile())).toBe(false);
  });
});
