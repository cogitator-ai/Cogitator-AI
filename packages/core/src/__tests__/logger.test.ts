import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cogitator } from '../cogitator';
import {
  Logger,
  createLogger,
  createLoggerFromConfig,
  getLogger,
  setLogger,
  type LogEntry,
} from '../logger';

const NOW = '2026-01-02T03:04:05.678Z';

/** Everything the console got, by the method that got it */
let printed: Array<[method: string, line: string]>;

beforeEach(() => {
  printed = [];
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((line: string) => {
      printed.push([method, line]);
    });
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setLogger(createLogger());
});

function logAll(logger: Logger) {
  logger.debug('d');
  logger.info('i');
  logger.warn('w');
  logger.error('e');
}

describe('Logger', () => {
  it.each(['json', 'pretty'] as const)('logs what JSON cannot hold, as %s', (format) => {
    const loop: Record<string, unknown> = { big: 1n };
    loop.self = loop;
    const lines: string[] = [];

    createLogger({ format, output: (_entry, line) => lines.push(line) }).warn('w', {
      loop,
      none: undefined,
    });

    expect(lines[0]).toContain('{"big":"1","self":"[Circular]"}');
  });

  it('logs what is at its level or above, its children too', () => {
    const levels = [
      ['debug', ['d', 'i', 'w', 'e']],
      ['info', ['i', 'w', 'e']],
      [undefined, ['i', 'w', 'e']],
      ['toString' as 'info', ['i', 'w', 'e']],
      ['warn', ['w', 'e']],
      ['error', ['e']],
      ['silent', []],
    ] as const;
    for (const [level, messages] of levels) {
      const seen: string[] = [];
      const logger = createLogger({ level, output: ({ message }) => seen.push(message) });

      logAll(logger);
      logAll(logger.child({ component: 'memory' }));

      expect(seen, String(level)).toEqual([...messages, ...messages]);
    }
  });

  it('adds the context of the logger, its child and the call, the nearest one winning', () => {
    const entries: LogEntry[] = [];
    const logger = new Logger(
      { output: (entry) => entries.push(entry) },
      { service: 'api', at: 'parent' }
    );

    logger.child({ requestId: 'r-1', at: 'child' }).info('a', { at: 'call' });
    logger.info('b');
    createLogger({ output: (entry) => entries.push(entry) }).info('c');

    expect(entries).toEqual([
      {
        level: 'info',
        message: 'a',
        timestamp: NOW,
        context: { service: 'api', requestId: 'r-1', at: 'call' },
      },
      { level: 'info', message: 'b', timestamp: NOW, context: { service: 'api', at: 'parent' } },
      { level: 'info', message: 'c', timestamp: NOW },
    ]);
  });

  it('prints a line a person reads, each level on its console method', () => {
    const logger = createLogger({ level: 'debug' });

    logAll(logger);
    logger.child({ user: 'ann', tries: 2 }).info('signed in');

    expect(printed).toEqual([
      ['log', '\x1b[90mDEBUG\x1b[0m 03:04:05 d'],
      ['log', '\x1b[36mINFO \x1b[0m 03:04:05 i'],
      ['warn', '\x1b[33mWARN \x1b[0m 03:04:05 w'],
      ['error', '\x1b[31mERROR\x1b[0m 03:04:05 e'],
      ['log', '\x1b[36mINFO \x1b[0m 03:04:05 signed in \x1b[90muser="ann" tries=2\x1b[0m'],
    ]);
  });

  it('prints one JSON object a line in json, children included', () => {
    createLogger({ format: 'json' }).child({ user: 'ann' }).info('signed in');

    expect(printed).toEqual([
      [
        'log',
        `{"level":"info","message":"signed in","timestamp":"${NOW}","context":{"user":"ann"}}`,
      ],
    ]);
  });
});

describe('getLogger', () => {
  /** The logger of a process that starts with `env` */
  async function started(env: Record<string, string>) {
    vi.resetModules();
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    return (await import('../logger')).getLogger();
  }

  it.each([
    [{ LOG_LEVEL: 'debug' }, 4],
    [{ LOG_LEVEL: 'error' }, 1],
    [{ LOG_LEVEL: 'silent' }, 0],
    [{ LOG_LEVEL: 'loud' }, 3],
    [{ LOG_LEVEL: 'toString' }, 3],
    [{ LOG_LEVEL: '' }, 3],
  ])('takes its level from %o', async (env, lines) => {
    logAll(await started(env));

    expect(printed).toHaveLength(lines);
  });

  it.each([
    ['production', /^\{"level":"info"/],
    ['development', /INFO .* i$/],
  ])('prints for NODE_ENV %s', async (nodeEnv, line) => {
    (await started({ NODE_ENV: nodeEnv, LOG_LEVEL: 'info' })).info('i');

    expect(printed[0][1]).toMatch(line);
  });

  it('gives the logger that was set', () => {
    const custom = createLogger({ level: 'error' });
    setLogger(custom);

    expect(getLogger()).toBe(custom);
  });
});

describe('createLoggerFromConfig', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cogitator-log-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('appends to logging.filePath, as JSON lines unless told otherwise', () => {
    const filePath = join(dir, 'app.log');
    const read = () => readFileSync(filePath, 'utf8').split('\n');

    logAll(createLoggerFromConfig({ level: 'warn', destination: 'file', filePath }));
    expect(read().map((line) => line && (JSON.parse(line) as LogEntry).message)).toEqual([
      'w',
      'e',
      '',
    ]);

    createLoggerFromConfig({ destination: 'file', filePath, format: 'pretty' }).info('i');
    expect(read()[2]).toBe('\x1b[36mINFO \x1b[0m 03:04:05 i');
    expect(printed).toEqual([]);
  });

  it('logs to the console while the file cannot be written, and says why once', () => {
    const folder = join(dir, 'logs');
    const filePath = join(folder, 'app.log');
    const logger = createLoggerFromConfig({ destination: 'file', filePath });
    logger.info('i');
    logger.error('e');

    expect(printed.map(([method]) => method)).toEqual(['warn', 'log', 'error']);
    expect(printed[0][1]).toMatch(/^Cannot write the log file .*app\.log.*ENOENT/);

    mkdirSync(folder);
    logger.info('back');
    expect(readFileSync(filePath, 'utf8')).toContain('"back"');
    expect(printed).toHaveLength(3);
  });

  it('logs to the console and says why when the file destination has no filePath', () => {
    createLoggerFromConfig({ destination: 'file' }).info('i');

    expect(printed.map(([method]) => method)).toEqual(['warn', 'log']);
    expect(printed[0][1]).toContain('logging.filePath is not set');
  });

  it('logs to the console and says why where there is no file system', () => {
    vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined as never);

    createLoggerFromConfig({ destination: 'file', filePath: join(dir, 'app.log') }).info('i');

    expect(printed.map(([method]) => method)).toEqual(['warn', 'log']);
    expect(printed[0][1]).toContain('this runtime has no file system');
  });

  it('makes the default logger of a Cogitator created with logging', () => {
    new Cogitator({ logging: { level: 'warn', format: 'json' } });
    logAll(getLogger());

    expect(printed.map(([, line]) => (JSON.parse(line) as LogEntry).message)).toEqual(['w', 'e']);
  });
});
