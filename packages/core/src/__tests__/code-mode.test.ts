import { it, expect, vi } from 'vitest';
import { z } from 'zod';
import type { CodeModeRequest } from '@cogitator-ai/sandbox';
import { createCodeModeTool } from '../tools/code-mode';
import { Cogitator } from '../runtime';
import { tool } from '../tool';

vi.mock('@cogitator-ai/sandbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cogitator-ai/sandbox')>()),
  runCodeMode: async ({ invoke, signal }: CodeModeRequest) =>
    invoke('lookup', { id: 1 }, signal ?? new AbortController().signal),
}));

const lookup = tool({
  name: 'lookup',
  description: 'Read',
  parameters: z.object({ id: z.number() }),
  sideEffects: ['database'],
  execute: async ({ id }) => id,
});

it('requires an explicit and unambiguous catalog and preserves side effects', () => {
  const authorize = () => true;
  expect(() => createCodeModeTool({ tools: [], authorize })).toThrow('explicit');
  expect(() => createCodeModeTool({ tools: [lookup, lookup], authorize })).toThrow('duplicate');
  const mode = createCodeModeTool({ tools: [lookup], authorize });
  expect(mode.sideEffects).toEqual(['process', 'database']);
  expect(() => createCodeModeTool({ tools: [mode], authorize })).toThrow('Invalid');
});

it('keeps the result of an approved call even if the observer fails', async () => {
  const runtime = new Cogitator({});
  try {
    const program = createCodeModeTool({
      tools: [lookup],
      authorize: () => true,
      onCall: () => {
        throw new Error('telemetry');
      },
    });
    const result = await runtime.invokeTool(program, { code: 'return tools.lookup({id:1})' });
    expect(result.error).toBeUndefined();
    expect(result.result).toBe(1);
  } finally {
    await runtime.close();
  }
});
