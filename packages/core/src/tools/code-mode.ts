import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  BaseToolContext,
  CodeModeLimits,
  Tool,
  ToolInvocationResult,
} from '@cogitator-ai/types';
import { getLogger } from '../logger';
import { tool, toolToSchema } from '../tool';

export interface CodeModeCall {
  name: string;
  callId: string;
  parentCallId?: string;
  runId: string;
  status: 'denied' | 'failed' | 'succeeded';
  durationMs: number;
}

type Invoke = (
  tool: Tool,
  args: Record<string, unknown>,
  id: string,
  signal: AbortSignal
) => Promise<ToolInvocationResult>;
const INVOKE = Symbol('code-mode-invoke');
const programs = new WeakSet<object>();

export function bindCodeMode(tool: Tool | undefined, invoke: Invoke) {
  return tool && programs.has(tool.execute) ? { [INVOKE]: invoke } : {};
}

export interface CodeModeOptions {
  tools: readonly Tool[];
  limits?: CodeModeLimits;
  /** Every request also needs this grant before the runtime evaluates its own rules. */
  authorize(
    name: string,
    args: Readonly<Record<string, unknown>>,
    context: BaseToolContext
  ): boolean | Promise<boolean>;
  onCall?(event: CodeModeCall): void;
}

/** Expose a private tool catalog to TypeScript programs in a disposable Docker sandbox. */
export function createCodeModeTool(options: CodeModeOptions): Tool {
  const catalog = new Map<string, Tool>();
  for (const candidate of options.tools) {
    if (candidate.name === 'code_mode' || catalog.has(candidate.name))
      throw new Error('Invalid or duplicate Code Mode tool: ' + candidate.name);
    catalog.set(candidate.name, candidate);
  }
  if (!catalog.size) throw new Error('Code Mode requires an explicit list of tools');
  const schemas = JSON.stringify([...catalog.values()].map(toolToSchema));
  const program = tool({
    name: 'code_mode',
    description:
      'Run the body of an async TypeScript function. Call await tools[name](args) and return one JSON value. Calls run in order, including in Promise.all. Console output is unavailable. Allowed tools: ' +
      schemas,
    parameters: z.strictObject({ code: z.string().min(1).max(65536) }),
    sideEffects: [
      'process',
      ...new Set(
        options.tools
          .flatMap((item) => item.sideEffects ?? [])
          .filter((effect) => effect !== 'process')
      ),
    ],
    async execute({ code }, parent) {
      const { [INVOKE]: invoke, ...context } = parent as BaseToolContext & { [INVOKE]?: Invoke };
      if (!invoke) throw new Error('Code Mode requires a Cogitator run or invokeTool()');
      const { runCodeMode, CodeModeToolError } = await import('@cogitator-ai/sandbox');
      if (!runCodeMode) throw new Error('Update @cogitator-ai/sandbox to a version with Code Mode');
      return runCodeMode({
        code,
        limits: options.limits,
        signal: parent.signal,
        async invoke(name, args, signal) {
          const callId = 'code_' + randomUUID();
          const start = Date.now();
          let status: CodeModeCall['status'] = 'denied';
          try {
            const target = catalog.get(name);
            if (
              !target ||
              (await options.authorize(name, structuredClone(args), { ...context, signal })) !==
                true
            ) {
              throw new Error('Code Mode tool not authorized');
            }
            signal.throwIfAborted();
            status = 'failed';
            const result = await invoke(target, args, callId, signal);
            if (
              result.pendingApproval ||
              result.errorCode === 'PERMISSION_DENIED' ||
              result.permission?.decision === 'deny'
            ) {
              status = 'denied';
              throw new Error('Code Mode tool not approved');
            }
            if (result.error !== undefined)
              throw new CodeModeToolError('Code Mode tool failed: ' + target.name);
            status = 'succeeded';
            return result.result;
          } finally {
            const observerFailed = () => getLogger().warn('Code Mode observer failed', { callId });
            try {
              void Promise.resolve(
                options.onCall?.({
                  name,
                  callId,
                  parentCallId: parent.toolCallId,
                  runId: parent.runId,
                  status,
                  durationMs: Date.now() - start,
                })
              ).catch(observerFailed);
            } catch {
              observerFailed();
            }
          }
        },
      });
    },
  });
  programs.add(program.execute);
  return program;
}
