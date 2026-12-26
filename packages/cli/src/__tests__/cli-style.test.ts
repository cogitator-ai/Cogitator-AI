import { describe, it, expect, afterEach, vi } from 'vitest';
import { CommanderError } from 'commander';
import {
  CommandError,
  debugEnabled,
  EXIT,
  exitCodeOf,
  reportFailure,
  UsageError,
} from '../utils/cli.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('exit codes', () => {
  it('are 0 for done, 1 for failed and 2 for a wrong command line', () => {
    expect(exitCodeOf(new CommandError('deploy failed'))).toBe(EXIT.failed);
    expect(exitCodeOf(new UsageError('unknown target'))).toBe(EXIT.usage);
    expect(exitCodeOf(new CommanderError(1, 'commander.unknownOption', 'x'))).toBe(EXIT.usage);
    expect(exitCodeOf(new CommanderError(1, 'commander.somethingElse', 'x'))).toBe(EXIT.failed);
    expect(exitCodeOf(new CommanderError(0, 'commander.helpDisplayed', ''))).toBe(EXIT.ok);
    expect(exitCodeOf(new Error('boom'))).toBe(EXIT.failed);
  });
});

describe('failures', () => {
  it('print JSON on stdout with --json', () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => lines.push(String(line)));
    const code = reportFailure(
      new UsageError('Unsupported deploy target: "x"', ['Available targets: docker, fly']),
      {
        json: true,
      }
    );
    expect(code).toBe(2);
    expect(JSON.parse(lines.join('\n'))).toEqual({
      ok: false,
      error: {
        message: 'Unsupported deploy target: "x"',
        exitCode: 2,
        hints: ['Available targets: docker, fly'],
      },
    });
  });

  it('print the message and hints on stderr, with the stack only under COGITATOR_DEBUG', () => {
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) =>
      lines.push(args.map(String).join(' '))
    );
    reportFailure(new Error('boom'), { json: false, env: {} });
    expect(lines.join('\n')).toContain('boom');
    expect(lines.join('\n')).toContain('COGITATOR_DEBUG=1');
    expect(lines.join('\n')).not.toContain('at ');

    lines.length = 0;
    reportFailure(new Error('boom'), { json: false, env: { COGITATOR_DEBUG: '1' } });
    expect(lines.join('\n')).toMatch(/Error: boom\n\s+at /);
    expect(debugEnabled({ COGITATOR_DEBUG: 'false' })).toBe(false);

    lines.length = 0;
    reportFailure(new CommandError('No project here', { hints: ['Run "cogitator init"'] }), {
      json: false,
      env: {},
    });
    expect(lines.join('\n')).toContain('Run "cogitator init"');
    expect(lines.join('\n')).not.toContain('COGITATOR_DEBUG');
  });
});
