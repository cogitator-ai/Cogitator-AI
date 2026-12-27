import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { MockLLMBackend } from '@cogitator-ai/test-utils';
import type { SandboxConfig, ToolCall } from '@cogitator-ai/types';
import { buildExtismTestModule } from '../../helpers/extism-module';

const IMAGE = 'alpine:3.19';

let cogitator: Cogitator | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  await cogitator?.close();
  cogitator = undefined;
});

/** A run whose model makes `calls`, one per turn, then answers */
function setup(sandbox: SandboxConfig, calls: Record<string, unknown>[], timeout?: number) {
  const onHost = vi.fn(async () => 'ran on the host');
  const backend = new MockLLMBackend();
  backend.setResponses([
    ...calls.map((args, i) => ({
      content: '',
      toolCalls: [{ id: `call-${i}`, name: 'work', arguments: args }] as ToolCall[],
      finishReason: 'tool_calls' as const,
    })),
    { content: 'Done.' },
  ]);
  cogitator = new Cogitator({ llm: { backends: { mock: backend }, retry: false } });
  const work = tool({
    name: 'work',
    description: 'Works in a sandbox',
    parameters: z.looseObject({ command: z.string().optional() }),
    sandbox,
    ...(timeout && { timeout }),
    execute: onHost,
  });
  const agent = new Agent({
    name: 'worker',
    model: 'mock/scripted',
    instructions: 'Work.',
    tools: [work],
  });
  const toolMessages = () =>
    backend
      .getLastCall()!
      .messages.filter((message) => message.role === 'tool')
      .map((message) => JSON.parse(String(message.content)) as Record<string, unknown>);
  return { cogitator, agent, onHost, toolMessages };
}

describe.skipIf(process.env.TEST_DOCKER !== 'true')('An agent whose tool runs in Docker', () => {
  it('gets what the command did in a container without a network or the host environment', async () => {
    vi.stubEnv('SANDBOX_E2E_SECRET', 'leaked');
    const { cogitator, agent, onHost, toolMessages } = setup({ type: 'docker', image: IMAGE }, [
      {
        command:
          'cat /etc/alpine-release; ls /sys/class/net | grep -E "^(eth|en|wl)" || echo offline; echo "${SANDBOX_E2E_SECRET:-hidden}"; exit 3',
      },
    ]);

    const result = await cogitator.run(agent, { input: 'Look around' });

    expect(result.output).toBe('Done.');
    expect(toolMessages()).toEqual([
      expect.objectContaining({
        stdout: expect.stringMatching(/^3\.19\.\d+\noffline\nhidden\n$/),
        stderr: '',
        exitCode: 3,
        timedOut: false,
      }),
    ]);
    expect(onHost).not.toHaveBeenCalled();
  });

  it('stops the command when its run is aborted', async () => {
    const { cogitator, agent, toolMessages } = setup({ type: 'docker', image: IMAGE }, [
      { command: 'sleep 60' },
    ]);
    const controller = new AbortController();
    const started = Date.now();

    const run = cogitator.run(agent, {
      input: 'Wait',
      signal: controller.signal,
      onToolCall: () => void setTimeout(() => controller.abort(new Error('changed my mind')), 500),
    });

    await expect(run).rejects.toThrow('changed my mind');
    expect(toolMessages()).toEqual([]);
    await cogitator.close();
    expect(Date.now() - started).toBeLessThan(30_000);
  });
});

describe('An agent whose tool is a WASM module', () => {
  let dir: string;
  let wasmModule: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-wasm-e2e-'));
    wasmModule = join(dir, 'module.wasm');
    writeFileSync(wasmModule, buildExtismTestModule());
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('gets the output of the module for its arguments', async () => {
    const { cogitator, agent, onHost, toolMessages } = setup(
      { type: 'wasm', wasmModule, wasmFunction: 'echo' },
      [{ command: 'hello' }]
    );

    await cogitator.run(agent, { input: 'Echo' });

    expect(toolMessages()).toEqual([{ command: 'hello' }]);
    expect(onHost).not.toHaveBeenCalled();
  });

  it('is told of a module that never ends, and goes on', async () => {
    const { cogitator, agent, toolMessages } = setup(
      { type: 'wasm', wasmModule, wasmFunction: 'spin' },
      [{}],
      400
    );

    const result = await cogitator.run(agent, { input: 'Spin' });

    expect(result.output).toBe('Done.');
    expect(toolMessages()).toEqual([
      { error: expect.stringContaining('timed out in the WASM sandbox') },
    ]);
  });
});
