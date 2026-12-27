import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  Agent,
  Cogitator,
  LocalWorkspace,
  tool,
  toolOutput,
  workspaceTools,
  type RunResult,
} from '@cogitator-ai/core';
import {
  AgentStreamSession,
  StreamEventSchema,
  type StreamEvent,
} from '@cogitator-ai/server-shared';
import { MockLLMBackend } from '@cogitator-ai/test-utils';
import { createTestAgent, createTestCogitator, ollamaSkipReason } from '../../helpers/setup';

const weather = tool({
  name: 'get_weather',
  description: 'Get the current temperature of a city',
  parameters: z.object({ city: z.string().describe('City name') }),
  presentation: ({ city }) => ({ label: 'Weather', icon: 'cloud', detail: city }),
  execute: async ({ city }, context) => {
    context.update?.({ content: `asking about ${city}` });
    return toolOutput({ content: { city, celsius: 21 }, details: { source: 'station 7' } });
  },
});

describe.skipIf((await ollamaSkipReason()) !== null)('Core: a streamed tool call on Ollama', () => {
  it('reaches the client as one call that opens, closes, updates and answers, and the thread whole', async () => {
    const cogitator = createTestCogitator({ memory: true });
    const agent = createTestAgent({
      instructions:
        'You answer weather questions. Always call get_weather first, then answer with the temperature.',
      tools: [weather],
      maxTokens: 256,
    });

    let events: StreamEvent[] = [];
    let result: RunResult | undefined;
    for (let attempt = 0; attempt < 5 && !result?.toolCalls.length; attempt++) {
      events = [];
      const session = new AgentStreamSession((event) => events.push(event));
      session.start();
      result = await cogitator.run(agent, {
        input: 'Call the get_weather tool for Oslo, then tell me how warm it is.',
        threadId: session.threadId,
        stream: true,
        ...session.callbacks,
      });
      session.complete(result);
    }

    const [call] = result!.toolCalls;
    expect(call?.name).toBe('get_weather');
    for (const event of events) StreamEventSchema.parse(event);
    const ofCall = events.filter(
      (event) =>
        ('id' in event && event.id === call!.id) ||
        ('toolCallId' in event && event.toolCallId === call!.id)
    );
    expect(ofCall.map((event) => event.type).filter((type) => type !== 'tool-call-delta')).toEqual([
      'tool-call-start',
      'tool-call-end',
      'tool-update',
      'tool-result',
    ]);
    const written = ofCall.map((event) =>
      event.type === 'tool-call-delta' ? event.argsTextDelta : ''
    );
    expect(JSON.parse(written.join(''))).toEqual(call!.arguments);
    expect(ofCall.at(-1)).toMatchObject({
      result: { celsius: 21 },
      details: { source: 'station 7' },
      presentation: { label: 'Weather' },
    });

    const entries = await cogitator.memory!.getEntries({
      threadId: result!.threadId,
      includeToolCalls: true,
    });
    if (!entries.success) throw new Error(entries.error);
    const stored = entries.data.find((entry) => entry.message.role === 'tool');
    expect(stored?.message.toolCallId).toBe(call!.id);
    expect(stored?.metadata).toMatchObject({
      details: { source: 'station 7' },
      presentation: { label: 'Weather', icon: 'cloud' },
    });
    expect(String(stored?.message.content)).not.toContain('station 7');
    await cogitator.close();
  });
});

describe('Core: runs that share a workspace', () => {
  it('both keep their edit of a file they edit at once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tool-execution-e2e-'));
    const workspace = new LocalWorkspace({ root });
    await workspace.write('notes.md', 'start\n');
    const edit = async (marker: string) => {
      const backend = new MockLLMBackend().setResponses([
        {
          toolCalls: [
            {
              id: `edit_${marker}`,
              name: 'edit_file',
              arguments: {
                path: 'notes.md',
                oldString: 'start\n',
                newString: `start\n${marker}\n`,
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        { content: 'Edited.' },
      ]);
      const cogitator = new Cogitator({ llm: { backends: { mock: backend } } });
      const agent = new Agent({
        name: `editor_${marker}`,
        model: 'mock/m',
        instructions: 'Edit.',
        tools: workspaceTools(),
        workspace,
      });
      await cogitator.run(agent, { input: 'Edit the notes' });
      await cogitator.close();
    };

    try {
      const markers = Array.from({ length: 6 }, (_, i) => `edit-${i}`);
      await Promise.all(markers.map(edit));

      const lines = (await readFile(join(root, 'notes.md'), 'utf8')).trim().split('\n');
      expect(lines[0]).toBe('start');
      expect(lines.slice(1).sort()).toEqual(markers);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
