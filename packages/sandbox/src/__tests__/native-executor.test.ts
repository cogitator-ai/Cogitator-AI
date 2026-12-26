import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  SandboxConfig,
  SandboxExecutionRequest,
  SandboxExecutionResult,
} from '@cogitator-ai/types';
import { NativeSandboxExecutor } from '../executors/native';

const executor = new NativeSandboxExecutor();

async function run(
  request: SandboxExecutionRequest,
  config: Partial<SandboxConfig> = {}
): Promise<SandboxExecutionResult> {
  const result = await executor.execute(request, { type: 'native', timeout: 10_000, ...config });
  if (!result.success) throw new Error(`Expected success, got: ${result.error}`);
  return result.data;
}

describe('NativeSandboxExecutor', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('refuses an empty command', async () => {
    expect(await executor.execute({ command: [] }, { type: 'native' })).toEqual({
      success: false,
      error: 'Command array is empty',
    });
  });

  it('runs a single string through the shell and returns both streams and the exit code', async () => {
    const result = await run({ command: ['echo out && echo error >&2; exit 42'] });
    expect(result).toMatchObject({
      stdout: 'out\n',
      stderr: 'error\n',
      exitCode: 42,
      timedOut: false,
    });
    expect(result.duration).toBeLessThan(60_000);
  });

  it('keeps several strings as argv, with nothing in them read by a shell', async () => {
    const args = ['a b', '(c)', 'x; echo injected', '$(id)', '`id`', "'"];
    const { stdout, exitCode } = await run({
      command: ['node', '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...args],
    });
    expect(JSON.parse(stdout)).toEqual(args);
    expect(exitCode).toBe(0);
  });

  it('pipes stdin to the process', async () => {
    const command = ['node', '-e', 'process.stdin.pipe(process.stdout)'];
    expect((await run({ command, stdin: 'from stdin' })).stdout).toBe('from stdin');
  });

  it('takes the variables of the request over those of the config, and none of the host', async () => {
    vi.stubEnv('SANDBOX_HOST_SECRET', 'top-secret');
    const { stdout } = await run(
      { command: ['echo "$A $B ${SANDBOX_HOST_SECRET:-missing}"'], env: { A: 'request' } },
      { env: { A: 'config', B: 'kept' } }
    );
    expect(stdout.trim()).toBe('request kept missing');
  });

  it('works in the directory of the request, else in the configured one', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'native-cwd-')));
    try {
      const requested = await run({ command: ['pwd -P'], cwd: dir }, { workdir: tmpdir() });
      expect(requested.stdout.trim()).toBe(dir);
      expect((await run({ command: ['pwd -P'] }, { workdir: dir })).stdout.trim()).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('kills the whole process tree on a timeout without waiting for grandchildren', async () => {
    const started = Date.now();
    const result = await run({ command: ['sh', '-c', 'sleep 30; echo done'], timeout: 300 });
    expect(result).toMatchObject({
      stdout: '',
      stderr: 'Command timed out after 300ms',
      exitCode: 124,
      timedOut: true,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('takes the timeout of the config when the request has none', async () => {
    expect((await run({ command: ['sleep', '10'] }, { timeout: 100 })).timedOut).toBe(true);
  });

  it('caps captured output while still draining the process', async () => {
    const result = await run({
      command: ['node', '-e', 'process.stdout.write("x".repeat(200000))'],
    });
    expect(result.stdout.length).toBe(50_000);
    expect(result.exitCode).toBe(0);
  });

  it('reports what a shell would for a missing, a not executable and a killed command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'native-exec-'));
    try {
      writeFileSync(join(dir, 'plain'), 'text');
      const results = await Promise.all([
        run({ command: ['definitely-not-a-command-12345', '--flag'] }),
        run({ command: [join(dir, 'plain'), '--flag'] }),
        run({ command: ['sh', '-c', 'kill -TERM $$'] }),
      ]);
      expect(results.map((result) => result.exitCode)).toEqual([127, 126, 143]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
