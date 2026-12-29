import { z } from 'zod';
import type { Tool } from '@cogitator-ai/types';
import { tool } from '../tool';

const meters = new WeakSet<object>();

export function isContextMeter(candidate: Tool | undefined): boolean {
  return candidate !== undefined && meters.has(candidate);
}

/** The adaptive harness carries the schema. Each run binds it to its own counters and ledger. */
export function contextMeterTool(measure?: (release: string[], runId: string) => unknown): Tool {
  const meter = tool({
    name: 'context_meter',
    description:
      'Inspect conversation size, remaining turns and budget limits. When clearing is enabled, release can request old outputs by toolCallId. Requests below clearAtLeast wait for more. Use recall_tool_output to read a cleared output again.',
    parameters: z.strictObject({
      release: z.array(z.string().min(1)).max(50).optional(),
    }),
    isConcurrencySafe: false,
    execute: async ({ release }, context) => {
      if (!measure) throw new Error('context_meter requires an active harness run');
      return measure(release ?? [], context.runId);
    },
  });
  meters.add(meter);
  return meter;
}
