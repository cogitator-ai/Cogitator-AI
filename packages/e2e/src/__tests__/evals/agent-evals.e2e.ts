import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import {
  Dataset,
  EvalSuite,
  RunStore,
  compareRuns,
  contains,
  exactMatch,
  loadRun,
  relevance,
  retrievalRecall,
  runtimeInvariant,
  threshold,
  toolCalls,
  trajectory,
} from '@cogitator-ai/evals';
import { evalMatchers } from '@cogitator-ai/evals/matchers';
import { InMemoryEmbeddingAdapter } from '@cogitator-ai/memory';
import { MarkdownLoader, RAGPipelineBuilder, createSearchTool } from '@cogitator-ai/rag';
import type { EmbeddingService } from '@cogitator-ai/types';
import { startFakeOllama, type FakeMessage, type FakeOllama } from '../../helpers/fake-ollama';

expect.extend(evalMatchers);

const MODEL = 'ollama/qwen2.5:0.5b';
const VOCABULARY = ['refund', 'vacation', 'password'];

const embed = (text: string) =>
  VOCABULARY.map((term) => text.toLowerCase().split(term).length - 1 + 0.01);

const embeddingService: EmbeddingService = {
  model: 'keyword-test',
  dimensions: VOCABULARY.length,
  embed: async (text) => embed(text),
  embedBatch: async (texts) => texts.map(embed),
};

describe('Evals: agents of a real runtime', () => {
  let dir: string;
  let fake: FakeOllama | undefined;
  let cogitator: Cogitator;

  /** Runs `reply` as the model, a token of input at $1 and one of output at $2 */
  async function runtime(reply: Parameters<typeof startFakeOllama>[0]) {
    fake = await startFakeOllama(reply, ['qwen2.5:0.5b']);
    cogitator = new Cogitator({
      llm: {
        providers: { ollama: { baseUrl: fake.url } },
        pricing: { [MODEL]: { input: 1_000_000, output: 2_000_000 } },
      },
      memory: { adapter: 'memory' },
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cogitator-evals-'));
  });

  afterEach(async () => {
    await cogitator.close();
    await fake?.close();
    fake = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it('checks the committed payment across concurrent resumes of each paused trial', async () => {
    await runtime((messages) =>
      messages.at(-1)?.role === 'tool'
        ? { content: 'paid' }
        : { toolCalls: [{ name: 'pay', arguments: { amount: 12 } }] }
    );
    const ledger = new Map<string, number[]>();
    const result = await new EvalSuite({
      dataset: Dataset.from([{ input: 'Pay 12', expected: 'paid' }]),
      trials: 2,
      target: {
        fn: async (input, { trialId, signal }) => {
          const payments = ledger.get(trialId) ?? [];
          ledger.set(trialId, payments);
          const agent = new Agent({
            name: 'payments',
            model: MODEL,
            instructions: 'Make the requested payment.',
            tools: [
              tool({
                name: 'pay',
                description: 'Charge the card',
                requiresApproval: true,
                parameters: z.object({ amount: z.number() }),
                execute: async ({ amount }) => {
                  payments.push(amount);
                  return 'charged';
                },
              }),
            ],
          });
          const paused = await cogitator.run(agent, { input, signal, threadId: trialId });
          expect(paused.status).toBe('paused');
          expect(payments).toHaveLength(0);
          const approvals = { defaultDecision: { approved: true } } as const;
          const resumes = await Promise.allSettled([
            cogitator.resume(agent, trialId, approvals),
            cogitator.resume(agent, trialId, approvals),
          ]);
          const completed = resumes.filter((reply) => reply.status === 'fulfilled');
          expect(completed).toHaveLength(1);
          expect(resumes.find((reply) => reply.status === 'rejected')?.reason).toMatchObject({
            code: 'RUN_NOT_PAUSED',
          });
          return completed[0]!.value.output;
        },
      },
      metrics: [
        exactMatch(),
        runtimeInvariant({
          expect: { effects: ['pay'], finalState: { charged: 12 } },
          observe: ({ trialId }) => {
            const payments = trialId && ledger.get(trialId);
            if (!payments) return undefined;
            return {
              effects: payments.map(() => 'pay'),
              finalState: { charged: payments.reduce((total, value) => total + value, 0) },
            };
          },
        }),
      ],
      assertions: [threshold('runtimeInvariant', 1)],
    }).run();
    expect(result.results[0]?.trials?.map((trial) => trial.error)).toEqual([undefined, undefined]);
    expect(result.assertions[0]?.passed).toBe(true);
    expect(result.aggregated.exactMatch?.mean).toBe(1);
    expect(ledger.size).toBe(2);
  });

  it('scores the tools, the passages and the answers of a conversation, judged and paid for', async () => {
    writeFileSync(
      join(dir, 'handbook.md'),
      'A refund is issued within 5 days.\n\nEvery employee gets 25 vacation days.\n\nReset your password online.'
    );
    const pipeline = new RAGPipelineBuilder()
      .withLoader(new MarkdownLoader())
      .withEmbeddingService(embeddingService)
      .withEmbeddingAdapter(new InMemoryEmbeddingAdapter())
      .withConfig({
        chunking: { strategy: 'recursive', chunkSize: 45, chunkOverlap: 0 },
        retrieval: { strategy: 'similarity', topK: 1 },
      })
      .build();
    await pipeline.ingest(join(dir, 'handbook.md'));

    const isJudge = (messages: FakeMessage[]) =>
      messages.some(({ content }) => content.includes('evaluating the relevance'));
    await runtime((messages) => {
      const last = messages.at(-1)!;
      if (isJudge(messages)) {
        return { content: JSON.stringify({ score: 0.75, reasoning: 'to the point' }) };
      }
      if (last.role !== 'tool') {
        return { toolCalls: [{ name: 'rag_search', arguments: { query: last.content } }] };
      }
      const { results } = JSON.parse(last.content) as { results: Array<{ content: string }> };
      return { content: results[0]!.content };
    });

    const result = await new EvalSuite({
      dataset: Dataset.from([
        {
          input: 'How long does a refund take?',
          turns: ['And how many vacation days are there?'],
          expected: '25 vacation days',
          expectedToolCalls: [
            { name: 'rag_search', arguments: { query: 'How long does a refund take?' } },
            { name: 'rag_search' },
          ],
          expectedPassages: ['A refund is issued within 5 days', '25 vacation days'],
        },
      ]),
      target: {
        cogitator,
        agent: new Agent({
          name: 'handbook',
          model: MODEL,
          instructions: 'Answer from the handbook.',
          tools: [tool(createSearchTool(pipeline))],
        }),
      },
      metrics: [
        contains(),
        toolCalls({ arguments: 'subset' }),
        trajectory(),
        retrievalRecall(),
        relevance(),
      ],
      judge: { model: MODEL },
    }).run();

    const [scored] = result.results;
    expect(scored!.error).toBeUndefined();
    expect(scored!.turns?.map((turn) => turn.output)).toEqual([
      'A refund is issued within 5 days.',
      'Every employee gets 25 vacation days.',
    ]);
    expect(Object.fromEntries(scored!.scores.map(({ name, score }) => [name, score]))).toEqual({
      contains: 1,
      toolCalls: 1,
      trajectory: 1,
      retrievalRecall: 1,
      relevance: 0.75,
    });
    expect(scored).toHaveCalledTool('rag_search', { query: 'How long does a refund take?' });
    expect(scored).toHaveRetrieved('25 vacation days');

    const asked = fake!.requests.filter(({ messages }) => !isJudge(messages));
    expect(asked[2]!.messages.map(({ role }) => role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ]);
    const call = 12 * 1 + 7 * 2;
    expect(result.stats).toMatchObject({
      targetCost: 4 * call,
      judgeCost: call,
      cost: 5 * call,
    });
  });

  it('compares two saved runs by the prompt versions their agent ran on', async () => {
    await runtime((messages) => {
      const city = messages.at(-1)!.content.includes('France') ? 'Paris' : 'Rome';
      return { content: messages[0]!.content.includes('sentence') ? `It is ${city}.` : city };
    });
    const agent = new Agent({ name: 'capitals', model: MODEL, instructions: 'Answer.' });
    const store = new RunStore(join(dir, 'runs'));
    const runWith = async (instructions: string) => {
      await cogitator.prompts.deploy(agent, instructions);
      const result = await new EvalSuite({
        name: 'capitals',
        dataset: Dataset.from([
          { input: 'The capital of France?', expected: 'Paris' },
          { input: 'The capital of Italy?', expected: 'Rome' },
        ]),
        target: { agent, cogitator },
        metrics: [exactMatch(), contains()],
      }).run();
      return { result, path: store.save(result) };
    };

    const base = await runWith('Reply with the city only.');
    const head = await runWith('Reply with a full sentence.');

    const saved = loadRun(base.path);
    expect(saved.prompts).toEqual([expect.objectContaining({ key: 'capitals', version: 1 })]);
    expect(saved.config.target).toEqual({ kind: 'agent', name: 'capitals', model: MODEL });
    const traces = saved.results.map((result) => result.traceId);
    expect(new Set(traces).size).toBe(2);
    for (const trace of traces) expect(trace).toMatch(/^[0-9a-f]{32}$/);

    const comparison = compareRuns(
      store.load(base.result.runId),
      store.latest({ name: 'capitals' })!,
      { seed: 1 }
    );
    expect(comparison.head.runId).toBe(head.result.runId);
    expect(comparison.metrics.exactMatch).toMatchObject({ base: 1, head: 0 });
    expect(comparison.metrics.exactMatch!.regressed).toHaveLength(2);
    expect(comparison.metrics.contains).toMatchObject({ base: 1, head: 1 });
    expect(comparison.warnings).toEqual([
      expect.stringMatching(/^Prompt 'capitals' differs: the base run used v1 .* the head run v2/),
    ]);
    expect(readFileSync(base.path, 'utf8')).toContain('"Paris"');
  });

  it('hangs up on the model when an attempt times out', async () => {
    let closed = false;
    const silent = createServer((_req, res) => {
      res.once('close', () => {
        closed = true;
      });
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    cogitator = new Cogitator({
      llm: {
        providers: {
          ollama: { baseUrl: `http://127.0.0.1:${(silent.address() as AddressInfo).port}` },
        },
      },
    });

    const result = await new EvalSuite({
      dataset: Dataset.from([{ input: 'Write an essay.' }]),
      target: {
        cogitator,
        agent: new Agent({ name: 'essayist', model: MODEL, instructions: 'Write.' }),
      },
      metrics: [contains()],
      timeout: 1_000,
    }).run();

    expect(result.results[0]!.error).toBe('Timed out after 1000ms');
    expect(result.stats.errors).toBe(1);
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 5_000 });
    silent.closeAllConnections();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  });
});
