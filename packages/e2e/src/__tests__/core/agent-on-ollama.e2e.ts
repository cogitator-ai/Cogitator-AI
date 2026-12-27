import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  Cogitator,
  GEN_AI,
  tool,
  type RunResult,
  type Span,
  type ToolContext,
} from '@cogitator-ai/core';
import type { ToolCall, ToolResult } from '@cogitator-ai/types';
import { createTestAgent, createTestCogitator, ollamaSkipReason } from '../../helpers/setup';

describe.skipIf((await ollamaSkipReason()) !== null)('Core: an agent on a real Ollama', () => {
  let cogitator: Cogitator;

  beforeAll(() => {
    cogitator = createTestCogitator({ memory: true });
  });

  afterAll(async () => {
    await cogitator.close();
  });

  it('runs the tool the model calls and accounts for the whole run', async () => {
    let contexts: ToolContext[] = [];
    let executed: Array<{ a: number; b: number }> = [];
    const multiply = tool({
      name: 'multiply',
      description: 'Multiply two numbers together. Returns the product.',
      parameters: z.object({ a: z.number(), b: z.number() }),
      execute: async (args, context) => {
        executed.push(args);
        contexts.push(context);
        return { product: args.a * args.b };
      },
    });
    const agent = createTestAgent({
      instructions: 'You cannot do math. You MUST call the multiply tool for any multiplication.',
      tools: [multiply],
      maxTokens: 256,
    });

    let started: string[] = [];
    let calls: ToolCall[] = [];
    let results: ToolResult[] = [];
    let spans: Span[] = [];
    let completed: RunResult[] = [];
    let threadId = '';
    let result: RunResult | undefined;
    for (let attempt = 0; attempt < 5 && executed.length === 0; attempt++) {
      [contexts, executed, started, calls, results, spans, completed] = [
        [],
        [],
        [],
        [],
        [],
        [],
        [],
      ];
      threadId = `multiply-${attempt}`;
      result = await cogitator.run(agent, {
        input: 'What is 15 times 7? Call the multiply tool with a=15 and b=7.',
        threadId,
        onRunStart: ({ runId }) => started.push(runId),
        onToolCall: (call) => calls.push(call),
        onToolResult: (toolResult) => results.push(toolResult),
        onSpan: (span) => spans.push(span),
        onRunComplete: (run) => completed.push(run),
      });
    }

    const run = result!;
    expect(run.status).toBe('completed');
    expect(run.threadId).toBe(threadId);
    expect(started).toEqual([run.runId]);
    expect(completed.map(({ runId, output }) => ({ runId, output }))).toEqual([
      { runId: run.runId, output: run.output },
    ]);
    expect(contexts[0]).toMatchObject({ runId: run.runId, agentId: agent.id });

    expect(calls.length).toBeGreaterThan(0);
    expect(run.toolCalls).toEqual(calls);
    expect(results.map(({ callId }) => callId)).toEqual(calls.map(({ id }) => id));
    const ran = results.filter(({ error }) => !error);
    expect(ran.map(({ result: value }) => value)).toEqual(
      executed.map(({ a, b }) => ({ product: a * b }))
    );
    const answers = run.messages.filter((message) => message.role === 'tool');
    expect(answers.map((message) => message.toolCallId)).toEqual(calls.map(({ id }) => id));

    const chats = spans.filter((span) => span.name === 'llm.chat');
    expect(chats.length).toBeGreaterThanOrEqual(2);
    const tokens = (attribute: string) =>
      chats.reduce((sum, span) => sum + Number(span.attributes[attribute]), 0);
    expect(run.usage.inputTokens).toBe(tokens(GEN_AI.usageInputTokens));
    expect(run.usage.outputTokens).toBe(tokens(GEN_AI.usageOutputTokens));
    expect(run.usage.inputTokens).toBeGreaterThan(0);
    expect(run.usage.outputTokens).toBeGreaterThan(0);
    expect(run.usage.totalTokens).toBe(run.usage.inputTokens + run.usage.outputTokens);
  });

  it('streams an answer in pieces that add up to it, up to the token limit', async () => {
    const tokens: string[] = [];

    const result = await cogitator.run(
      createTestAgent({ instructions: 'You write very long stories.', maxTokens: 24 }),
      {
        input: 'Tell me the whole history of the Roman Empire.',
        stream: true,
        onToken: (token) => tokens.push(token),
      }
    );

    expect(tokens.length).toBeGreaterThan(5);
    expect(tokens.join('')).toBe(result.output);
    expect(result.usage.outputTokens).toBe(24);
    expect(result.truncated).toBe(true);
  });

  it('ends an answer at a stop sequence', async () => {
    const agent = createTestAgent({ maxTokens: 64 }).clone({ stopSequences: ['e', 'a', 'o'] });

    const result = await cogitator.run(agent, { input: 'Describe the sea in two sentences.' });

    expect(result.output).not.toMatch(/[eao]/);
    expect(result.truncated).not.toBe(true);
    expect(result.usage.outputTokens).toBeLessThan(64);
  });

  it('holds the answer to a JSON schema', async () => {
    const Weather = z.object({
      city: z.string(),
      celsius: z.number(),
      sky: z.enum(['clear', 'cloudy']),
    });

    const result = await cogitator.run(
      createTestAgent({
        instructions: 'You describe the weather.',
        responseFormat: { type: 'json_schema', schema: Weather },
      }),
      { input: 'It is 21 degrees Celsius with a clear sky in Rome. Describe it.' }
    );

    expect(Weather.parse(result.structured)).toEqual(JSON.parse(result.output));
  });
});
