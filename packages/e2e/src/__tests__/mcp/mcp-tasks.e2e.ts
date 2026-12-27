import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { MCPClient, serveAgents, InMemoryMCPClientTaskStore } from '@cogitator-ai/mcp';
import { MockLLMBackend } from '@cogitator-ai/test-utils';
import type { Tool, ToolCall } from '@cogitator-ai/types';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, name, arguments: args };
}

interface SlowAgent {
  /** How long the model takes to answer first */
  delay?: number;
  requiresApproval?: boolean;
  execute: Tool<{ env: string }, string>['execute'];
}

async function serveSlowAgent({ delay, requiresApproval, execute }: SlowAgent) {
  const deploy = tool({
    name: 'deploy',
    description: 'Deploy the app',
    parameters: z.object({ env: z.string() }),
    requiresApproval,
    execute,
  }) as Tool;
  const backend = new MockLLMBackend().setResponses([
    {
      toolCalls: [call('d1', 'deploy', { env: 'prod' })],
      finishReason: 'tool_calls',
      delay,
    },
    { content: 'Deployed to prod.', finishReason: 'stop' },
  ]);
  const cog = new Cogitator({
    llm: { backends: { mock: backend }, retry: false },
    memory: { adapter: 'memory' },
  });
  cleanups.push(() => cog.close());
  const agent = new Agent({
    name: 'release',
    model: 'mock/scripted',
    instructions: 'Ship releases.',
    tools: [deploy],
  });
  const server = await serveAgents(cog, agent, {
    transport: 'http',
    host: '127.0.0.1',
    port: 0,
    tasks: { promoteAfterMs: 100, pollIntervalMs: 50 },
  });
  cleanups.push(() => server.stop());
  return { url: `http://127.0.0.1:${server.getPort()}/mcp`, backend };
}

describe('long agent runs as MCP tasks', () => {
  it('runs a slow agent as a task the client polls, its approval asked in the task', async () => {
    const deploys = vi.fn(async ({ env }: { env: string }) => `deployed to ${env}`);
    const { url } = await serveSlowAgent({ delay: 600, requiresApproval: true, execute: deploys });
    const asked: string[] = [];
    const store = new InMemoryMCPClientTaskStore();
    const client = await MCPClient.connect({
      transport: 'http',
      url,
      tasks: { store },
      elicitation: async (request) => {
        asked.push(request.message);
        return { action: 'accept', content: { approve: true } };
      },
    });
    cleanups.push(() => client.close());

    const pending = client.callTool('release', { task: 'Ship it' }, { toolCallId: 'tc-release' });
    await vi.waitFor(async () => expect(await store.get('tc-release')).toBeDefined(), {
      timeout: 5000,
    });
    const answer = (await pending) as { status: string; output: string };

    expect(answer).toMatchObject({ status: 'completed', output: 'Deployed to prod.' });
    expect(asked[0]).toContain('deploy');
    expect(deploys).toHaveBeenCalledTimes(1);
    expect(await store.get('tc-release')).toBeUndefined();
  });

  it('cancels the task, its run and the tool in it, when the call aborts', async () => {
    const tool = { started: false, aborted: false };
    const { url, backend } = await serveSlowAgent({
      execute: (_args, { signal }) =>
        new Promise<string>((_resolve, reject) => {
          tool.started = true;
          signal.addEventListener('abort', () => {
            tool.aborted = true;
            reject(new Error('stopped'));
          });
        }),
    });
    const store = new InMemoryMCPClientTaskStore();
    const client = await MCPClient.connect({ transport: 'http', url, tasks: { store } });
    cleanups.push(() => client.close());
    const controller = new AbortController();
    const pending = client.callTool(
      'release',
      { task: 'Ship it' },
      { signal: controller.signal, toolCallId: 'tc-release' }
    );
    const failed = expect(pending).rejects.toThrow('stopped by the user');
    await vi.waitFor(async () => expect(await store.get('tc-release')).toBeDefined(), {
      timeout: 5000,
    });
    expect(tool).toEqual({ started: true, aborted: false });

    controller.abort(new Error('stopped by the user'));

    await failed;
    await vi.waitFor(() => expect(tool.aborted).toBe(true), { timeout: 5000 });
    expect(backend.getCallCount()).toBe(1);
  });
});
