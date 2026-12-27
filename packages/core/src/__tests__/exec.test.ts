import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { exec } from '../tools/exec';
import { createToolContext } from './helpers/tool-context';

const context = createToolContext();

describe('exec', () => {
  it('asks for approval before every command', () => {
    expect(exec.requiresApproval).toBe(true);
  });

  it('gives what a command printed and its exit code', async () => {
    expect(await exec.execute({ command: 'echo out; echo err >&2' }, context)).toEqual({
      stdout: 'out\n',
      stderr: 'err\n',
      exitCode: 0,
      truncatedStdout: false,
      truncatedStderr: false,
      command: 'echo out; echo err >&2',
    });
    expect(await exec.execute({ command: 'echo out; echo err >&2; exit 42' }, context)).toEqual({
      stdout: 'out\n',
      stderr: 'err\n',
      exitCode: 42,
      truncatedStdout: false,
      truncatedStderr: false,
      command: 'echo out; echo err >&2; exit 42',
    });
  });

  it('runs in the folder and with the variables it is given, on top of its own', async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'exec-')));
    vi.stubEnv('COGITATOR_EXEC_OWN', 'own');
    try {
      const result = await exec.execute(
        { command: 'pwd; echo "$COGITATOR_EXEC_OWN $GIVEN"', cwd, env: { GIVEN: 'given' } },
        context
      );
      expect(result).toMatchObject({ stdout: `${cwd}\nown given\n` });
    } finally {
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('cuts long output and says which stream it cut', async () => {
    const print = (length: number) => `head -c ${length} /dev/zero | tr "\\0" x`;
    const result = await exec.execute(
      { command: `${print(50_001)}; ${print(50_000)} >&2` },
      context
    );
    expect(result).toMatchObject({ truncatedStdout: true, truncatedStderr: false });
    expect(result).toMatchObject({ stdout: 'x'.repeat(50_000), stderr: 'x'.repeat(50_000) });
    expect(await exec.execute({ command: `${print(50_001)}; exit 3` }, context)).toMatchObject({
      exitCode: 3,
      stdout: 'x'.repeat(50_000),
      truncatedStdout: true,
    });
  });

  it('says a command that prints without end was stopped for that, not for its time', async () => {
    const result = await exec.execute({ command: 'yes', timeout: 60_000 }, context);

    expect(result).toMatchObject({
      error: expect.stringContaining('more than 10 MB'),
      truncatedStdout: true,
    });
  });

  it('stops a command at its timeout', async () => {
    expect(await exec.execute({ command: 'sleep 10', timeout: 100 }, context)).toEqual({
      error: 'Command timed out after 100ms',
      command: 'sleep 10',
      timeout: 100,
    });
  });

  it('stops a command when its call is aborted, and starts none after', async () => {
    const controller = new AbortController();
    const aborted = createToolContext({ signal: controller.signal });
    const running = exec.execute({ command: 'sleep 10' }, aborted);
    controller.abort();
    expect(await running).toEqual({ error: 'Command aborted', command: 'sleep 10' });
    expect(await exec.execute({ command: 'echo late' }, aborted)).toEqual({
      error: 'Command aborted',
      command: 'echo late',
    });
  });
});
