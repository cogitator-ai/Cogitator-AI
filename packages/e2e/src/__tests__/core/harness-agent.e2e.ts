import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Cogitator, createHarnessAgent, type HarnessAgent } from '@cogitator-ai/core';
import { MockLLMBackend, type MockChatResponse } from '@cogitator-ai/test-utils';
import type { ToolCall } from '@cogitator-ai/types';
import { getTestModel, ollamaSkipReason } from '../../helpers/setup';

let base: string;
let harness: HarnessAgent | undefined;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'harness-agent-e2e-')));
});

afterEach(async () => {
  await harness?.dispose();
  harness = undefined;
  rmSync(base, { recursive: true, force: true });
});

const turn = (...calls: ToolCall[]): MockChatResponse => ({
  content: '',
  toolCalls: calls,
  finishReason: 'tool_calls',
});

describe('Harness agent in a runtime', () => {
  it('lets an adaptive agent release and recall one output while preserving approvals and limits', async () => {
    const root = join(base, 'project');
    harness = createHarnessAgent({
      workspace: root,
      preset: 'adaptive',
      model: 'mock/m',
      maxIterations: 6,
      budget: { session: { maxToolCalls: 8 } },
      compaction: { clearToolOutputs: { keep: 1, cacheAware: true } },
    });
    await harness.workspace?.start();
    const content = 'observed-'.repeat(200);
    writeFileSync(join(root, 'notes.txt'), content);
    writeFileSync(join(root, 'more.txt'), content);
    const backend = new MockLLMBackend().setResponses([
      turn({ id: 'first', name: 'read_file', arguments: { path: 'notes.txt' } }),
      turn({ id: 'last', name: 'read_file', arguments: { path: 'more.txt' } }),
      turn({
        id: 'meter',
        name: 'context_meter',
        arguments: { release: ['first', 'last', 'unknown'] },
      }),
      turn({ id: 'again', name: 'recall_tool_output', arguments: { toolCallId: 'first' } }),
      turn({
        id: 'denied',
        name: 'write_file',
        arguments: { path: 'notes.txt', content: 'replaced' },
      }),
      { content: 'Done.' },
    ]);
    const cog = new Cogitator(
      harness.mergeConfig({ llm: { backends: { mock: backend }, retry: false } })
    );
    try {
      const asked: string[] = [];
      const result = await cog.run(harness.agent, {
        input: 'Inspect the file',
        ...harness.runOptions,
        onApproval: (request) => {
          asked.push(request.toolName);
          return { approved: false };
        },
      });
      const message = (turn: number, id: string) =>
        backend.getCalls()[turn]?.messages.find((m) => m.toolCallId === id)?.content;
      expect(JSON.parse(String(message(3, 'meter')))).toMatchObject({
        iteration: 3,
        remainingTurns: 3,
        requested: ['first'],
        limits: [{ scope: 'session', metric: 'toolCalls', limit: 8, remaining: 5 }],
      });
      expect(message(3, 'first')).toContain('Output cleared');
      expect(message(3, 'last')).toContain('observed-');
      expect(message(4, 'again')).toContain('observed-');
      expect(result.messages.find((m) => m.toolCallId === 'first')?.content).toContain('observed-');
      expect(asked).toEqual(['write_file']);
      expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toEqual(content);
    } finally {
      await cog.close();
    }
  });

  it('reads the project, delegates to the general-purpose subagent and asks before it writes', async () => {
    const root = join(base, 'project');
    harness = createHarnessAgent({
      workspace: root,
      model: 'lead/m',
      subagents: {
        agents: { 'general-purpose': { description: 'Does tasks', model: 'delegate/m' } },
      },
    });
    await harness.workspace?.start();
    writeFileSync(join(root, 'AGENTS.md'), 'Name every file in kebab-case.\n');
    const lead = new MockLLMBackend().setResponses([
      turn({
        id: 'a1',
        name: 'agent',
        arguments: {
          description: 'write the summary',
          prompt: 'Write "all good" to summary.md',
          subagent_type: 'general-purpose',
        },
      }),
      { content: 'The subagent wrote summary.md.' },
    ]);
    const delegate = new MockLLMBackend().setResponses([
      turn({
        id: 'w1',
        name: 'write_file',
        arguments: { path: 'summary.md', content: 'all good' },
      }),
      { content: 'Wrote summary.md.' },
    ]);
    const cog = new Cogitator(
      harness.mergeConfig({ llm: { backends: { lead, delegate }, retry: false } })
    );
    const asked: string[] = [];
    try {
      const result = await cog.run(harness.agent, {
        input: 'Summarize the project into summary.md',
        ...harness.runOptions,
        onApproval: (request) => {
          asked.push(request.toolName);
          return { approved: true };
        },
      });

      expect(result.output).toBe('The subagent wrote summary.md.');
      expect(readFileSync(join(root, 'summary.md'), 'utf8')).toBe('all good');
      expect(asked).toEqual(['write_file']);
      expect(result.instructions?.map((file) => file.path)).toEqual(['AGENTS.md']);
      const system = String(lead.getCalls()[0]?.messages[0]?.content);
      expect(system).toContain('Name every file in kebab-case.');
      expect(system).toContain('## Subagents');
    } finally {
      await cog.close();
    }
  });
});

describe.skipIf((await ollamaSkipReason()) !== null)('Harness agent on a real Ollama', () => {
  it('sends the schemas of all its tools in a form the server takes', async () => {
    const model = `ollama/${getTestModel()}`;
    harness = createHarnessAgent({ workspace: join(base, 'project'), model, maxIterations: 1 });
    const cog = new Cogitator(harness.mergeConfig({ llm: { defaultModel: model } }));
    let offered: string[] = [];
    try {
      const result = await cog.run(harness.agent, {
        input: 'Say hello.',
        ...harness.runOptions,
        middleware: [
          {
            name: 'tools',
            wrapModelCall: (call, next) => {
              offered = (call.request.tools ?? []).map((tool) => tool.name);
              return next(call);
            },
          },
        ],
        onApproval: () => ({ approved: false }),
      });

      expect(offered).toEqual(
        expect.arrayContaining(['read_file', 'edit_file', 'run_command', 'write_todos', 'agent'])
      );
      expect(result.status).toBe('completed');
      expect(result.usage.inputTokens).toBeGreaterThan(0);
    } finally {
      await cog.close();
    }
  });
});
