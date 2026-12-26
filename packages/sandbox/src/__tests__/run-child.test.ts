import { describe, expect, it } from 'vitest';
import { runChild, type RunChildOptions } from '../utils/run-child';

const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };

async function run(script: string, options: Partial<RunChildOptions> = {}) {
  const outcome = await runChild({
    file: process.execPath,
    args: ['-e', script],
    env,
    timeout: 10_000,
    maxOutput: 1024,
    ...options,
  });
  if ('aborted' in outcome) throw new Error('aborted');
  return outcome.result;
}

describe('runChild', () => {
  it('gives the process extra inputs on descriptors 3 and on, each closed at its end', async () => {
    const script =
      'const read = (fd) => fs.readFileSync(fd).toString("hex"); console.log(read(3), read(4))';
    const extraInputs = [Uint8Array.from([0, 255, 10]), new Uint8Array(100_000).fill(1)];
    const { stdout, exitCode } = await run(script, { extraInputs, maxOutput: 1024 * 1024 });
    expect(stdout).toBe(`00ff0a ${'01'.repeat(100_000)}\n`);
    expect(exitCode).toBe(0);
  });

  it('outlives a process that reads none of its inputs', async () => {
    const result = await run('process.exit(3)', {
      stdin: 'x'.repeat(5_000_000),
      extraInputs: [new Uint8Array(5_000_000)],
    });
    expect(result.exitCode).toBe(3);
  });

  it('keeps what the process wrote to stderr before a timeout', async () => {
    const result = await run('console.error("so far"); setInterval(() => {}, 1000)', {
      timeout: 1_000,
    });
    expect(result).toMatchObject({ stderr: 'so far\n', exitCode: 124, timedOut: true });
  });

  it('caps each stream by bytes across chunks', async () => {
    const script =
      'const write = (text) => { fs.writeSync(1, text); fs.writeSync(2, text) }; write("a".repeat(6)); setTimeout(() => write("b".repeat(6)), 50)';
    expect(await run(script, { maxOutput: 10 })).toMatchObject({
      stdout: 'aaaaaabbbb',
      stderr: 'aaaaaabbbb',
    });
  });

  it('starts nothing for a signal that is aborted already', async () => {
    const outcome = await runChild({
      file: '/no/such/file',
      args: [],
      env,
      timeout: 1_000,
      maxOutput: 10,
      signal: AbortSignal.abort(),
    });
    expect(outcome).toEqual({ aborted: true });
  });
});
