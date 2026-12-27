import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Agent, Cogitator, PostgresTraceStore } from '@cogitator-ai/core';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const MODEL = 'qwen2.5:0.5b';
const connectionString = process.env.TEST_POSTGRES_URL;

describe.skipIf(!connectionString)('Core: prompt versions and A/B tests in Postgres', () => {
  const schema = `e2e_prompts_${process.pid}`;
  let store: PostgresTraceStore;
  let fake: FakeOllama;

  const agent = () =>
    new Agent({ name: 'greeter', model: `ollama/${MODEL}`, instructions: 'Say APPLE.' });

  /** Runs `work` in a runtime of its own on the schema, as another process would */
  async function inProcess<T>(work: (cogitator: Cogitator) => Promise<T>): Promise<T> {
    const cogitator = new Cogitator({
      llm: { providers: { ollama: { baseUrl: fake.url } } },
      prompts: { versions: store.instructionVersions(), abTests: store.abTests() },
    });
    try {
      return await work(cogitator);
    } finally {
      await cogitator.close();
    }
  }

  beforeAll(async () => {
    store = new PostgresTraceStore({ connectionString: connectionString!, schema });
    await store.connect();
  });

  afterAll(async () => {
    await store.disconnect();
    const client = new pg.Client({ connectionString });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });

  beforeEach(async () => {
    fake = await startFakeOllama(
      (messages) => ({ content: /Say (\w+)\./.exec(messages[0]!.content)?.[1] ?? 'nothing' }),
      [MODEL]
    );
  });

  afterEach(async () => {
    await fake.close();
  });

  it('runs a deployed version in a new process, counts its runs and rolls back', async () => {
    const v1 = await inProcess((cogitator) => cogitator.prompts.deploy('greeter', 'Say BANANA.'));

    await inProcess(async (cogitator) => {
      const deployed = await cogitator.run(agent(), { input: 'Go.' });
      expect(deployed.output).toBe('BANANA');
      expect(deployed.prompt).toEqual({ key: 'greeter', versionId: v1.id, version: 1 });
      expect((await cogitator.prompts.current('greeter'))?.metrics.runCount).toBe(1);
      await cogitator.prompts.deploy('greeter', 'Say CHERRY.');
    });

    await inProcess(async (cogitator) => {
      expect((await cogitator.run(agent(), { input: 'Go.' })).output).toBe('CHERRY');
      await cogitator.prompts.rollbackTo('greeter');
    });

    const rolledBack = await inProcess((cogitator) => cogitator.run(agent(), { input: 'Go.' }));
    expect(rolledBack.output).toBe('BANANA');
    expect(rolledBack.prompt?.version).toBe(3);
  });

  it('keeps every thread on its variant across processes and counts both variants', async () => {
    const tested = () =>
      new Agent({ name: 'fruit', model: `ollama/${MODEL}`, instructions: 'Say APPLE.' });
    const test = await inProcess((cogitator) =>
      cogitator.prompts.startABTest(tested(), {
        name: 'fruit',
        treatment: 'Say MANGO.',
        minSampleSize: 1000,
      })
    );
    const threads = Array.from({ length: 12 }, (_, i) => `thread-${i}`);
    const answers = () =>
      inProcess(async (cogitator) => {
        const outputs: string[] = [];
        for (const threadId of threads) {
          const run = await cogitator.run(tested(), { input: 'Go.', threadId });
          expect(run.output).toBe(run.prompt?.abTest?.variant === 'treatment' ? 'MANGO' : 'APPLE');
          outputs.push(run.output);
        }
        return outputs;
      });

    const first = await answers();
    expect(new Set(first)).toEqual(new Set(['APPLE', 'MANGO']));
    expect(await answers()).toEqual(first);

    const stored = await store.abTests().get(test.id);
    const mango = first.filter((output) => output === 'MANGO').length;
    expect(stored?.treatmentResults.sampleSize).toBe(mango * 2);
    expect(stored?.controlResults.sampleSize).toBe((threads.length - mango) * 2);
  });
});
