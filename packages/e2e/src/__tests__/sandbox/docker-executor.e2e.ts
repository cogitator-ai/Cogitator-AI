import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SandboxManager, type SandboxExecutionRequest } from '@cogitator-ai/sandbox';

const IMAGE = 'alpine:3.19';

describe.skipIf(process.env.TEST_DOCKER !== 'true')('A command in a Docker container', () => {
  let manager: SandboxManager;

  beforeAll(async () => {
    manager = new SandboxManager();
    await manager.initialize();
  });

  afterAll(async () => {
    await manager.shutdown();
  });

  async function run(request: SandboxExecutionRequest) {
    const result = await manager.execute(request, { type: 'docker', image: IMAGE });
    if (!result.success) throw new Error(result.error);
    return result.data;
  }

  it('gives a long output in order up to its limit, stdout apart from stderr', async () => {
    const { stdout, stderr } = await run({
      command: ['sh', '-c', 'seq 1 20000; seq 1 20000 >&2'],
    });
    const lines = Array.from({ length: 20_000 }, (_, i) => `${i + 1}\n`)
      .join('')
      .slice(0, 50_000);

    expect(stdout).toBe(lines);
    expect(stderr).toBe(lines);
  });

  it('reads its input to the end', async () => {
    expect(await run({ command: ['cat'], stdin: 'first\nlast' })).toMatchObject({
      stdout: 'first\nlast',
      exitCode: 0,
    });
  });

  it('is stopped at its timeout, keeping what it said', async () => {
    expect(
      await run({ command: ['sh', '-c', 'echo started; sleep 30'], timeout: 1500 })
    ).toMatchObject({ stdout: 'started\n', timedOut: true, exitCode: 124 });
  });
});
