import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { spawnMock, buildMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  buildMock: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock,
}));

vi.mock('@cogitator-ai/channels', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cogitator-ai/channels')>();
  return {
    ...actual,
    RuntimeBuilder: class {
      build = buildMock;
    },
  };
});

import { upCommand } from '../commands/up.js';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  readonly kill = vi.fn();

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.emit('exit', code, signal);
  }
}

const CONFIG = `name: jarvis
personality: helpful
llm:
  provider: ollama
  model: qwen2.5:0.5b
channels:
  telegram:
    ownerIds: ["42"]
  webchat:
    port: 8080
`;

let dir: string;
let configPath: string;
let children: FakeChild[];
let exits: unknown[];
let printed: string[];
let listeners: Map<'SIGINT' | 'SIGTERM', NodeJS.SignalsListener[]>;

/** Sends the process a signal the way the system would, to the handlers `up` added only. */
function receive(signal: 'SIGINT' | 'SIGTERM'): void {
  const before = listeners.get(signal) ?? [];
  for (const listener of process.listeners(signal)) {
    if (!before.includes(listener)) listener(signal);
  }
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cli-up-supervisor-'));
  configPath = join(dir, 'cogitator.yml');
  writeFileSync(configPath, CONFIG);
  children = [];
  exits = [];
  printed = [];
  listeners = new Map([
    ['SIGINT', process.listeners('SIGINT')],
    ['SIGTERM', process.listeners('SIGTERM')],
  ]);
  vi.stubEnv('COGITATOR_BRIDGE_HOST', undefined);
  spawnMock.mockReset().mockImplementation(() => {
    const child = new FakeChild();
    children.push(child);
    return child;
  });
  buildMock.mockReset().mockRejectedValue(new Error('runtime must be built in the child'));
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    exits.push(code);
    return undefined as never;
  });
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void printed.push(String(line)));
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
});

afterEach(() => {
  for (const [signal, before] of listeners) {
    for (const listener of process.listeners(signal)) {
      if (!before.includes(listener)) process.off(signal, listener);
    }
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('the supervisor of cogitator up', () => {
  const up = () => upCommand.parseAsync(['--config', configPath], { from: 'user' });

  it('runs the assistant in a child and starts it again each time it asks for a restart', async () => {
    await up();
    children[0].exit(78);
    children[1].exit(78);

    expect(spawnMock.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [
        process.execPath,
        [process.argv[1], 'up', '--no-restart-loop', '--config', configPath],
        expect.objectContaining({ stdio: 'inherit' }),
      ])
    );
    expect(exits).toEqual([]);
    expect(buildMock).not.toHaveBeenCalled();
  });

  it.each([
    [0, null, 0],
    [1, null, 1],
    [null, 'SIGKILL', 137],
  ] as const)('ends as the assistant ended: code %j, signal %j', async (code, signal, expected) => {
    await up();
    children[0].exit(code, signal);
    expect(exits).toEqual([expected]);
    expect(children).toHaveLength(1);
  });

  it('passes a signal to the assistant, waits for it and restarts nothing after', async () => {
    await up();
    receive('SIGTERM');
    expect(children[0].kill).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([]);

    children[0].exit(78);
    expect(children).toHaveLength(1);
    expect(exits).toEqual([78]);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'ends by the %s it got when the assistant has no time to answer it',
    async (signal, expected) => {
      await up();
      receive(signal);
      const [passedOn] = children[0].kill.mock.calls[0];
      children[0].exit(null, passedOn);
      expect(exits).toEqual([expected]);
    }
  );

  it('refuses a config it cannot run before it starts a child', async () => {
    writeFileSync(configPath, 'name: jarvis\n');
    await expect(up()).rejects.toThrow('Invalid assistant config');
    rmSync(configPath);
    await expect(up()).rejects.toThrow('Config not found');
    expect(children).toEqual([]);
  });
});

describe('the assistant of cogitator up', () => {
  const run = () =>
    upCommand.parseAsync(['--no-restart-loop', '--config', configPath], { from: 'user' });

  function runtime(overrides: { start?: () => Promise<void>; cleanup?: () => Promise<void> } = {}) {
    const built = {
      gateway: {
        start: vi.fn(overrides.start ?? (async () => undefined)),
        stats: { connectedChannels: ['telegram'] },
      },
      cleanup: vi.fn(overrides.cleanup ?? (async () => undefined)),
    };
    buildMock.mockReset().mockResolvedValue(built);
    return built;
  }

  it('lists only the channels that started, not ones skipped for a missing token', async () => {
    runtime();
    await run();
    expect(printed.join('\n')).toContain('Channels: telegram');
    expect(printed.join('\n')).not.toContain('webchat');
  });

  it('finishes what is queued on the first signal, then exits with 0', async () => {
    let finish = (): void => undefined;
    runtime({ cleanup: () => new Promise<void>((resolve) => (finish = resolve)) });
    await run();

    receive('SIGINT');
    await settled();
    expect(exits).toEqual([]);

    finish();
    await settled();
    expect(exits).toEqual([0]);
  });

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'takes a %s to the process group, passed on by the supervisor too, as one request',
    async (signal) => {
      await upCommand.parseAsync(['--restart-loop', '--config', configPath], { from: 'user' });
      receive(signal);
      const [passedOn] = children[0].kill.mock.calls[0];
      for (const listener of process.listeners(signal)) {
        if (!listeners.get(signal)?.includes(listener)) process.off(signal, listener);
      }
      exits.length = 0;

      runtime({ cleanup: () => new Promise<void>(() => undefined) });
      await run();
      receive(signal);
      receive(passedOn);
      expect(exits).toEqual([]);

      receive(signal);
      expect(exits).toEqual([1]);
    }
  );

  it('exits with 1 when it cannot stop cleanly', async () => {
    runtime({
      cleanup: async () => {
        throw new Error('disk full');
      },
    });
    await run();
    receive('SIGTERM');
    await settled();
    expect(exits).toEqual([1]);
  });

  it('cleans up and exits with 1 when the channels do not start', async () => {
    const { cleanup } = runtime({
      start: async () => {
        throw new Error('bad token');
      },
    });
    await run();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([1]);
    expect(printed.join('\n')).not.toContain('is running');
  });

  it('fails with the reason the runtime could not be built', async () => {
    buildMock.mockReset().mockRejectedValue(new Error('no such model'));
    await expect(run()).rejects.toThrow('no such model');
  });
});
