import { describe, expect, it } from 'vitest';
import { createTestAgent, createTestCogitator, ollamaSkipReason } from '../../helpers/setup';

describe.skipIf((await ollamaSkipReason()) !== null)('Core: aborting a run on Ollama', () => {
  it('keeps what was streamed of the answer as an interrupted message of the thread', async () => {
    const cogitator = createTestCogitator({ memory: true });
    const streamed: string[] = [];
    let onFirstToken!: () => void;
    const firstToken = new Promise<void>((resolve) => {
      onFirstToken = resolve;
    });
    const handle = cogitator.start(
      createTestAgent({ instructions: 'You write long, detailed stories.' }),
      {
        input: 'Write a long story about a lighthouse keeper, at least 500 words.',
        threadId: 'partial',
        stream: true,
        onToken: (token) => {
          streamed.push(token);
          onFirstToken();
        },
      }
    );
    await firstToken;
    handle.abort(new Error('stopped by the user'));
    await expect(handle.result).rejects.toThrow('stopped by the user');

    const entries = await cogitator.memory!.getEntries({ threadId: 'partial', types: 'all' });
    if (!entries.success) throw new Error(entries.error);
    const partial = entries.data.filter((entry) => entry.metadata?.interrupted === true);
    expect(partial.map((entry) => entry.message)).toEqual([
      expect.objectContaining({ role: 'assistant', content: streamed.join('') }),
    ]);
    expect(entries.data.at(-1)?.type).toBe('interrupt');
    await cogitator.close();
  });
});
