import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, LocalWorkspace, tool } from '@cogitator-ai/core';
import { MockLLMBackend, type MockChatResponse } from '@cogitator-ai/test-utils';
import type { DefinitionFileOptions, Message, ToolCall } from '@cogitator-ai/types';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const MODEL = 'qwen2.5:0.5b';

const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
  id,
  name,
  arguments: args,
});

const turn = (...calls: ToolCall[]): MockChatResponse => ({
  content: '',
  toolCalls: calls,
  finishReason: 'tool_calls',
});

const toolTexts = (messages: readonly Message[]): string[] =>
  messages.filter((message) => message.role === 'tool').map((message) => String(message.content));

let base: string;
let root: string;
let workspace: LocalWorkspace;
let files: DefinitionFileOptions;
let fake: FakeOllama;

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'e2e-subagents-')));
  root = join(base, 'repo');
  mkdirSync(join(root, '.claude', 'agents'), { recursive: true });
  writeFileSync(
    join(root, '.claude', 'agents', 'releaser.md'),
    '---\nname: releaser\ndescription: Releases builds\ntools: deploy, Agent\nmodel: inner/m\n---\nYou release builds with the deploy tool.\n'
  );
  writeFileSync(
    join(root, '.claude', 'agents', 'operator.md'),
    `---\nname: operator\ndescription: Runs deploys\ntools: deploy\nmodel: ollama/${MODEL}\n---\nYou operate deploys.\n`
  );
  workspace = new LocalWorkspace({ root });
  await workspace.start();
  fake = await startFakeOllama(
    (messages) =>
      messages.some((message) => message.role === 'tool')
        ? { content: 'eu is live' }
        : { toolCalls: [{ name: 'deploy', arguments: { target: 'eu' } }] },
    [MODEL]
  );
  files = { root, trusted: true, userDirs: [], managedDirs: [] };
});

afterEach(async () => {
  await fake.close();
  await workspace.dispose();
  rmSync(base, { recursive: true, force: true });
});

const deployed: string[] = [];
const deploy = tool({
  name: 'deploy',
  description: 'Deploys a build',
  parameters: z.object({ target: z.string() }),
  requiresApproval: true,
  execute: async ({ target }) => {
    deployed.push(target);
    return `deployed ${target}`;
  },
});

describe('Core: subagents from files', () => {
  it('runs each Markdown subagent on its own model and tools, its approval bubbling up two levels', async () => {
    deployed.length = 0;
    const outer = new MockLLMBackend().setResponses([
      turn(
        call('o1', 'agent', {
          description: 'release',
          prompt: 'ship eu',
          subagent_type: 'releaser',
        })
      ),
      { content: 'released' },
    ]);
    const inner = new MockLLMBackend().setResponses([
      turn(
        call('m1', 'agent', {
          description: 'deploy',
          prompt: 'deploy eu',
          subagent_type: 'operator',
        })
      ),
      { content: 'operator finished' },
    ]);
    const cogitator = new Cogitator({
      memory: { adapter: 'memory' },
      llm: {
        backends: { outer, inner },
        providers: { ollama: { baseUrl: fake.url } },
        retry: false,
      },
      subagents: { files, approvalMode: 'bubble' },
    });
    const lead = new Agent({
      name: 'lead',
      model: 'outer/m',
      instructions: 'You lead releases.',
      tools: [deploy],
      workspace,
    });

    const paused = await cogitator.run(lead, { input: 'release', threadId: 'e2e-bubble' });
    expect(paused.status).toBe('paused');
    const [approval] = paused.pendingApprovals ?? [];
    expect(paused.pendingApprovals).toHaveLength(1);
    expect(approval!.toolCallId).toMatch(/^o1\/m1\//);
    expect(approval).toMatchObject({ toolName: 'deploy', arguments: { target: 'eu' } });
    expect(paused.interrupts?.[0]?.details?.subagent).toBe('releaser/operator');

    const done = await cogitator.resume(lead, 'e2e-bubble', {
      responses: { [approval!.toolCallId]: { approved: true } },
    });
    expect(done.status).toBe('completed');
    expect(done.output).toBe('released');
    expect(deployed).toEqual(['eu']);
    expect(JSON.parse(toolTexts(done.messages)[0] ?? '{}')).toMatchObject({
      status: 'completed',
      output: 'operator finished',
    });
    expect(fake.requests.map((request) => request.tools)).toEqual([['deploy'], ['deploy']]);
    expect(fake.requests[0]!.messages[0]!.content).toContain('You operate deploys.');
    expect(fake.requests[1]!.messages.at(-1)).toMatchObject({
      role: 'tool',
      content: expect.stringContaining('deployed eu'),
    });
    await cogitator.close();
  });
});
