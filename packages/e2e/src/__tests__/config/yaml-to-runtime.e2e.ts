import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, loadDotenvFile } from '@cogitator-ai/config';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { MockLLMBackend } from '@cogitator-ai/test-utils';
import { z } from 'zod';
import { startFakeOllama } from '../../helpers/fake-ollama';

describe('A Cogitator configured by cogitator.yml', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'config-e2e-'));
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('COGITATOR_') || key.startsWith('OLLAMA_')) vi.stubEnv(key, undefined);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    [1, 'wait'],
    [8, 'clear'],
  ] as const)('uses the YAML cache horizon of %i calls to %s', async (expectedTurns, decision) => {
    const configPath = join(dir, 'cogitator.yml');
    writeFileSync(
      configPath,
      `llm:
  pricing:
    mock/m: { input: 1, inputCached: 0.01, output: 1 }
context:
  clearToolOutputs:
    trigger: 0
    keep: 1
    cacheAware: { expectedTurns: ${expectedTurns} }
`
    );
    const config = loadConfig({ configPath });
    const backend = new MockLLMBackend().setResponses([
      { toolCalls: [{ id: 'first', name: 'page', arguments: { page: 1 } }] },
      {
        toolCalls: [{ id: 'last', name: 'page', arguments: { page: 2 } }],
        usage: { inputTokens: 2000, cacheWriteTokens: 2000, outputTokens: 5, totalTokens: 2005 },
      },
      { content: 'Done' },
    ]);
    const cog = new Cogitator({ ...config, llm: { ...config.llm, backends: { mock: backend } } });
    try {
      const page = tool({
        name: 'page',
        description: 'Read one page',
        parameters: z.object({ page: z.number() }),
        execute: async () => 'x'.repeat(4000),
      });
      const agent = new Agent({
        name: 'reader',
        instructions: 'Read',
        model: 'mock/m',
        tools: [page],
      });
      const result = await cog.run(agent, { input: 'Go' });
      const spans = result.trace.spans.filter((span) => span.name === 'llm.chat');
      expect(spans.at(-1)?.attributes['context.cache.decision']).toBe(decision);
      const first = backend
        .getCalls()
        .at(-1)
        ?.messages.find((m) => m.toolCallId === 'first');
      expect(String(first?.content)).toContain(
        decision === 'wait' ? 'x'.repeat(4000) : 'Output cleared'
      );
    } finally {
      await cog.close();
    }
  });

  it('runs on the model and the server its file and .env name, and keeps memory where told', async () => {
    const fake = await startFakeOllama(() => ({ content: 'Four.' }), ['scripted']);
    const configPath = join(dir, 'cogitator.yml');
    writeFileSync(
      configPath,
      [
        'llm:',
        '  defaultProvider: ollama',
        '  defaultModel: ollama/${E2E_MODEL:-fallback-model}',
        '  providers:',
        '    ollama:',
        '      baseUrl: ${E2E_OLLAMA_URL}',
        'memory:',
        '  adapter: sqlite',
        '  sqlite:',
        `    path: ${join(dir, '${E2E_DB:-memory.db}')}`,
      ].join('\n')
    );
    writeFileSync(join(dir, '.env'), `E2E_OLLAMA_URL="${fake.url}"\nE2E_MODEL=scripted\n`);
    for (const [key, value] of Object.entries(loadDotenvFile(join(dir, '.env')))) {
      vi.stubEnv(key, value);
    }

    const ask = async (input: string) => {
      const cogitator = new Cogitator(loadConfig({ configPath }));
      try {
        const agent = new Agent({ name: 'counter', instructions: 'Count.' });
        return await cogitator.run(agent, { input, threadId: 'sums' });
      } finally {
        await cogitator.close();
      }
    };

    try {
      expect((await ask('What is 2 + 2?')).output).toBe('Four.');
      await ask('And twice that?');
      expect(fake.requests.map((request) => request.model)).toEqual(['scripted', 'scripted']);
      const sent = fake.requests[1].messages.map((message) => message.content);
      expect(sent).toEqual(['Count.', 'What is 2 + 2?', 'Four.', 'And twice that?']);
    } finally {
      await fake.close();
    }
  });
});
