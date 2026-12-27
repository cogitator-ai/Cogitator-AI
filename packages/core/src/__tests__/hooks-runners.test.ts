import { ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandHookHandler } from '@cogitator-ai/types';
import {
  commandLine,
  hookEnvironment,
  interpolateHeader,
  postHook,
  startCommand,
  urlAllowed,
  type CommandOptions,
} from '../hooks/runners';

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'hook-runners-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const node = (body: string): CommandHookHandler => ({
  type: 'command',
  command: process.execPath,
  args: ['-e', body],
});

const start = (handler: CommandHookHandler, options: Partial<CommandOptions> = {}) =>
  startCommand(handler, {
    input: '{}',
    projectDir: base,
    cwd: base,
    timeoutMs: 60_000,
    maxBytes: 1000,
    ...options,
  });

describe('command hooks', () => {
  it('keeps the bytes of each stream up to the limit, and says when it cut one', async () => {
    const print = (stdout: number, stderr: number) =>
      node(
        `process.stdout.write('o'.repeat(${stdout})); process.stderr.write('e'.repeat(${stderr}))`
      );
    const full = await start(print(1000, 20)).done;
    expect(full).toMatchObject({ exitCode: 0, truncated: false, stderr: 'e'.repeat(20) });
    expect(full.stdout).toHaveLength(1000);
    const cut = await start(print(200_000, 1001)).done;
    expect(cut).toMatchObject({ exitCode: 0, truncated: true });
    expect([cut.stdout, cut.stderr].map((text) => text.length)).toEqual([1000, 1000]);
    const errors = await start(print(0, 1001)).done;
    expect(errors.truncated).toBe(true);
  });

  it('survives a hook that exits without reading a large input', async () => {
    const outcome = await start(node('process.exit(3)'), { input: 'x'.repeat(5_000_000) }).done;
    expect(outcome).toMatchObject({ exitCode: 3, timedOut: false, aborted: false });
  });

  it('kills the hook when the run is aborted, before it started or while it runs', async () => {
    const waiting = node("process.stdout.write('up'); setInterval(() => {}, 1000)");
    const never = await start(waiting, { signal: AbortSignal.abort() }).done;
    expect(never).toMatchObject({ exitCode: null, aborted: true, timedOut: false });
    const controller = new AbortController();
    const running = start(waiting, { signal: controller.signal });
    controller.abort();
    expect(await running.done).toMatchObject({ exitCode: null, aborted: true });
  });

  it('signals nobody when its program never started: that would be the group of the host', async () => {
    const sent: string[] = [];
    const toChild = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(() => {
      sent.push('child');
      return true;
    });
    const toGroup = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      sent.push(pid < 0 ? 'its own group' : 'other');
      return true;
    });
    try {
      const missing: CommandHookHandler = {
        type: 'command',
        command: join(base, 'nothing'),
        args: [],
      };
      const outcome = await start(missing, { signal: AbortSignal.abort() }).done;
      expect(outcome).toMatchObject({ exitCode: null, aborted: true });
      expect(sent).toEqual([]);
      await start({ ...missing, command: '/usr/bin/true' }, { signal: AbortSignal.abort() }).done;
      expect(sent).toEqual(['its own group']);
    } finally {
      toChild.mockRestore();
      toGroup.mockRestore();
    }
  });

  it('says why a program or a folder that is not there could not start', async () => {
    const program = await start({ type: 'command', command: join(base, 'nothing'), args: [] }).done;
    expect(program).toMatchObject({ exitCode: null, stdout: '' });
    expect(program.startError).toContain('ENOENT');
    const folder = await start(node(''), { cwd: join(base, 'nowhere') }).done;
    expect(folder.startError).toContain('ENOENT');
  });

  it('puts the project folder into the arguments of an exec form as plain text', async () => {
    const hook = node('process.stdout.write(process.argv.slice(1).join("|"))');
    const outcome = await start(
      {
        ...hook,
        args: [...(hook.args ?? []), '${CLAUDE_PROJECT_DIR}/$(id)', '${COGITATOR_PROJECT_DIR}'],
      },
      { projectDir: '/a b/$HOME' }
    ).done;
    expect(outcome.stdout).toBe('/a b/$HOME/$(id)|/a b/$HOME');
  });

  it.each<[string, CommandHookHandler, NodeJS.Platform, string, string[]]>([
    [
      'the shell form to sh with the variables left to it',
      { type: 'command', command: 'echo "${CLAUDE_PROJECT_DIR}"' },
      'linux',
      '/bin/sh',
      ['-c', 'echo "${CLAUDE_PROJECT_DIR}"'],
    ],
    [
      'the shell form to PowerShell when asked, the variables from its environment',
      { type: 'command', command: '& ${CLAUDE_PROJECT_DIR}/x.ps1', shell: 'powershell' },
      'linux',
      'pwsh',
      ['-NoProfile', '-NonInteractive', '-Command', '& ${env:CLAUDE_PROJECT_DIR}/x.ps1'],
    ],
    [
      'the shell form to PowerShell on Windows',
      { type: 'command', command: '& ${COGITATOR_PROJECT_DIR}/x.ps1' },
      'win32',
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '& ${env:COGITATOR_PROJECT_DIR}/x.ps1'],
    ],
    [
      'the folder of a plugin to PowerShell, from its environment too',
      { type: 'command', command: '& "${CLAUDE_PLUGIN_ROOT}/x.ps1"' },
      'win32',
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '& "${env:CLAUDE_PLUGIN_ROOT}/x.ps1"'],
    ],
    [
      'the exec form to its program alone',
      { type: 'command', command: '${CLAUDE_PROJECT_DIR}/x', args: ['a; b'] },
      'win32',
      '/p/x',
      ['a; b'],
    ],
  ])('gives %s', (_name, handler, platform, file, args) => {
    expect(commandLine(handler, '/p', platform)).toEqual({ file, args });
  });
});

describe('the environment of hooks', () => {
  it('leaves out exporter variables, and all but the allowed ones under a policy', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'key=1');
    vi.stubEnv('HOOK_SECRET', 'zzz');
    vi.stubEnv('HOOK_NAME', 'n');
    const open = hookEnvironment('/p');
    expect(open.HOOK_SECRET).toBe('zzz');
    expect(open.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
    expect(
      hookEnvironment(
        '/p',
        { allow: ['HOOK_NAME', 'OTEL_EXPORTER_OTLP_HEADERS'] },
        { OPTION: 'o', CLAUDE_PROJECT_DIR: '/elsewhere' }
      )
    ).toEqual({
      HOOK_NAME: 'n',
      OPTION: 'o',
      CLAUDE_PROJECT_DIR: '/p',
      COGITATOR_PROJECT_DIR: '/p',
    });
  });

  it('puts only allowed variables into a header, the scope of the hook over the process', () => {
    vi.stubEnv('HOOK_TOKEN', 'process');
    vi.stubEnv('HOOK_SECRET', 'zzz');
    const allowed = new Set(['HOOK_TOKEN', 'HOOK_UNSET']);
    expect(interpolateHeader('$HOOK_TOKEN ${HOOK_SECRET}|${HOOK_UNSET}|$5', allowed)).toBe(
      'process ||$5'
    );
    expect(interpolateHeader('$HOOK_TOKEN_2', allowed)).toBe('');
    expect(
      interpolateHeader('${HOOK_TOKEN}$HOOK_SECRET', allowed, {
        HOOK_TOKEN: 'own',
        HOOK_SECRET: 's',
      })
    ).toBe('own');
  });
});

describe('the headers of HTTP hooks', () => {
  it('names a header that cannot be sent, and keeps its value to itself', async () => {
    vi.stubEnv('HOOK_TOKEN', 'tok-1\n-2');
    const outcome = await postHook(
      {
        type: 'http',
        url: 'http://127.0.0.1:9/',
        headers: { authorization: 'Bearer $HOOK_TOKEN' },
      },
      {
        input: '{}',
        timeoutMs: 60_000,
        maxBytes: 1000,
        signal: new AbortController().signal,
        allowedEnv: new Set(['HOOK_TOKEN']),
      }
    );
    expect(outcome.error).toBe('the header authorization holds characters a header cannot have');
  });
});

describe('the URLs of HTTP hooks', () => {
  it.each([
    ['https://hooks.example.com/a/b', 'https://hooks.example.com/*', true],
    ['https://hooks.example.com/a', 'https://hooks.example.com/a', true],
    ['https://a.example.com/x', 'https://*.example.com/*', true],
    ['https://hooks.example.com.evil.test/a', 'https://hooks.example.com/*', false],
    ['https://evil.test/?u=https://hooks.example.com/a', 'https://hooks.example.com/*', false],
    ['https://hooksXexample.com/a', 'https://hooks.example.com/*', false],
    ['http://hooks.example.com/a', 'https://hooks.example.com/*', false],
    ['https://hooks.example.com/a/more', 'https://hooks.example.com/a', false],
    ['https://hooks.example.com/a?b=(1)', 'https://hooks.example.com/a?b=(1)', true],
    ['https://hooks.example.com/b=(1)', 'https://hooks.example.com/a?b=(1)', false],
  ])('%s against %s: %s', (url, pattern, expected) => {
    expect(urlAllowed(url, ['https://other.test/*', pattern])).toBe(expected);
  });
});
