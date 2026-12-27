import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, loadDotenvFile } from '@cogitator-ai/config';
import { Agent, Cogitator } from '@cogitator-ai/core';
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
