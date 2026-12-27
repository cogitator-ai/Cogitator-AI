import { describe, it, expect, afterAll } from 'vitest';
import { Agent, Cogitator } from '@cogitator-ai/core';
import { MemoryFiles } from '@cogitator-ai/memory';
import type { MemoryFileAdapter } from '@cogitator-ai/types';

const describeAnthropic = process.env.ANTHROPIC_API_KEY ? describe : describe.skip;

const CLAUDE = 'anthropic/claude-haiku-5-5';

describeAnthropic('Memory: the native memory tool on Claude', () => {
  const cog = new Cogitator({
    llm: {
      defaultModel: CLAUDE,
      providers: {
        anthropic: {
          apiKey: process.env.ANTHROPIC_API_KEY!,
          ...(process.env.ANTHROPIC_WORKSPACE_ID && {
            headers: { 'anthropic-workspace-id': process.env.ANTHROPIC_WORKSPACE_ID },
          }),
        },
      },
    },
    memory: { adapter: 'memory', files: {} },
  });

  afterAll(async () => {
    await cog.close();
  });

  it(
    'lets Claude write and read its memory files with its own tool',
    { timeout: 180_000 },
    async () => {
      const agent = new Agent({
        name: 'claude-notes',
        model: CLAUDE,
        instructions: 'Keep what the user asks you to remember in your memory directory.',
      });

      const first = await cog.run(agent, {
        input: 'Remember for later conversations: my favourite tea is lapsang souchong.',
        userId: 'ana',
        threadId: 'claude-1',
      });
      expect(first.toolCalls.some((call) => call.name === 'memory')).toBe(true);

      const memory = (await cog.getMemory()) as unknown as MemoryFileAdapter;
      const files = await new MemoryFiles({ adapter: memory }).list({
        scope: { agentId: 'claude-notes', userId: 'ana' },
      });
      expect(files.map((file) => file.content.toLowerCase()).join('\n')).toContain('lapsang');

      const later = await cog.run(agent, {
        input: 'What is my favourite tea?',
        userId: 'ana',
        threadId: 'claude-2',
      });
      expect(later.output.toLowerCase()).toContain('lapsang');
    }
  );
});
