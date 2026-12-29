import { z } from 'zod';
import {
  countMessageTokens,
  countMessagesTokens,
  countToolCallsTokens,
} from '@cogitator-ai/memory';
import {
  CogitatorError,
  ErrorCode,
  type ClearedToolCall,
  type ClearToolOutputsConfig,
  type Message,
  type MessageContent,
  type RunMiddleware,
  type RunMiddlewareContext,
  type ToolCall,
} from '@cogitator-ai/types';
import { getLogger } from '../logger';
import { clearingCache } from './clear-cache';
import {
  isRecallToolOutput,
  outputContent,
  recalledCallId,
  RECALL_TOOL_OUTPUT,
} from '../tools/recall-tool-output';

const optionsSchema = z.object({
  trigger: z.number().int().nonnegative().default(100_000),
  keep: z.number().int().nonnegative().default(3),
  exclude: z.array(z.string()).readonly().default([]),
  clearInputs: z.boolean().default(false),
  clearAtLeast: z.number().int().nonnegative().default(0),
  cacheAware: z
    .union([z.boolean(), z.strictObject({ expectedTurns: z.number().int().positive() })])
    .optional(),
});

const STATE_KEY = 'cogitator:clear-tool-outputs';

/**
 * The key of the run's middleware state that names the tool outputs clearing leaves alone, as a
 * map of tool name to the most characters of its newest outputs kept. A run puts its own
 * `use_skill`, `tool_search` and `write_todos` there, so a tool of yours with one of these names
 * is cleared like any other.
 */
export const PINNED_TOOL_OUTPUTS = 'cogitator:pinned-tool-outputs';

/** Indexes of the results of `results` the run's pinned tools keep, newest first within each budget. */
function pinnedIndexes(
  messages: readonly Message[],
  results: readonly number[],
  nameOf: (message: Message) => string,
  pinned: ReadonlyMap<string, number> | undefined
): Set<number> {
  const kept = new Set<number>();
  if (!pinned || pinned.size === 0) return kept;
  const left = new Map(pinned);
  for (const index of [...results].reverse()) {
    const message = messages[index];
    if (!message) continue;
    const name = nameOf(message);
    const budget = left.get(name);
    if (budget === undefined) continue;
    const size = getTextLength(message.content);
    if (size > budget) continue;
    left.set(name, budget - size);
    kept.add(index);
  }
  return kept;
}

function pinnedOf(context: RunMiddlewareContext): ReadonlyMap<string, number> | undefined {
  const pinned = context.state.get(PINNED_TOOL_OUTPUTS);
  return pinned instanceof Map ? (pinned as ReadonlyMap<string, number>) : undefined;
}

function getTextLength(content: MessageContent): number {
  if (typeof content === 'string') return content.length;
  return content.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : 0), 0);
}
const CLEARED_ARGUMENTS_TEXT = 'Arguments cleared to save context';

/** What the clearing of a run did so far, kept in the run's middleware state. */
class ClearingLedger {
  /** The outputs the run cleared, by tool call id, for `recall_tool_output` */
  readonly held = new Map<string, MessageContent>();
  /** The arguments of the calls whose inputs the run cleared, by tool call id */
  readonly heldArguments = new Map<string, Record<string, unknown>>();
  /** The tool calls the run made itself */
  readonly ran = new Set<string>();
  cleared = 0;
  tokensFreed = 0;
  clearings = 0;
  minimum = 0;
  select?: (messages: readonly Message[]) => Candidate[];
  readonly requested = new Set<string>();
}

/** An adaptive agent may request an earlier clearing. The next turn checks eligibility again. */
export function requestClearing(
  state: ReadonlyMap<string, unknown>,
  messages: readonly Message[],
  release: string[]
): {
  clearing: 'disabled' | 'enabled' | 'below_minimum';
  clearAtLeast?: number;
  available: { toolCallId: string; tokens: number }[];
  requested: string[];
} {
  const ledger = state.get(STATE_KEY);
  if (!(ledger instanceof ClearingLedger) || !ledger.select)
    return { clearing: 'disabled', available: [], requested: [] };
  const available = ledger.select(messages).map(({ call }) => ({
    toolCallId: call.toolCallId,
    tokens: call.tokens,
  }));
  let requestedTokens = 0;
  for (const { toolCallId, tokens } of available) {
    if (release.includes(toolCallId)) ledger.requested.add(toolCallId);
    if (ledger.requested.has(toolCallId)) requestedTokens += tokens;
  }
  return {
    clearing:
      ledger.requested.size && requestedTokens < ledger.minimum ? 'below_minimum' : 'enabled',
    clearAtLeast: ledger.minimum,
    available: available.filter(({ toolCallId }) => !ledger.requested.has(toolCallId)).slice(0, 50),
    requested: [...ledger.requested],
  };
}

/** The note a cleared tool output is replaced with. */
export function clearedOutputNote(toolCallId: string): string {
  return `[Output cleared to save context. Call ${RECALL_TOOL_OUTPUT} with {"toolCallId":${JSON.stringify(toolCallId)}} to get it back.]`;
}

/** Whether `args` are the placeholder cleared tool call arguments are replaced with. */
export function isClearedArguments(args: Readonly<Record<string, unknown>>): boolean {
  const keys = Object.keys(args);
  return keys.length === 1 && args.cleared === CLEARED_ARGUMENTS_TEXT;
}

function clearedArguments(): Record<string, unknown> {
  return { cleared: CLEARED_ARGUMENTS_TEXT };
}

/**
 * Span attributes of what clearing did in a run whose middleware shared `state`: how many tool
 * outputs it cleared (`context.cleared_tool_outputs`), the tokens that freed
 * (`context.cleared_tool_output_tokens`) and how many times it cleared (`context.clearings`).
 * Empty when it cleared nothing.
 */
export function clearedToolOutputsAttributes(
  state: ReadonlyMap<string, unknown>
): Record<string, number> {
  const ledger = state.get(STATE_KEY);
  if (!(ledger instanceof ClearingLedger) || ledger.clearings === 0) return {};
  return {
    'context.cleared_tool_outputs': ledger.cleared,
    'context.cleared_tool_output_tokens': ledger.tokensFreed,
    'context.clearings': ledger.clearings,
  };
}

/**
 * `messages` with every output and argument the clearing of a run replaced given back, for what
 * outlives the turn: a paused run's checkpoint, which a resumed run clears again from, and the
 * messages of its result. `messages` itself stays as it is.
 */
export function restoreClearedOutputs(
  messages: readonly Message[],
  state: ReadonlyMap<string, unknown>
): Message[] {
  const ledger = state.get(STATE_KEY);
  if (!(ledger instanceof ClearingLedger) || ledger.clearings === 0) return [...messages];
  return messages.map((message) => {
    const id = message.toolCallId;
    const held = id === undefined ? undefined : ledger.held.get(id);
    if (message.role === 'tool' && id !== undefined && held !== undefined) {
      return message.content === clearedOutputNote(id) ? { ...message, content: held } : message;
    }
    const calls = toolCallsOf(message);
    if (!calls?.some((call) => ledger.heldArguments.has(call.id))) return message;
    const toolCalls = calls.map((call) => {
      const original = ledger.heldArguments.get(call.id);
      return original && isClearedArguments(call.arguments)
        ? { ...call, arguments: original }
        : call;
    });
    const restored: Message & { toolCalls: ToolCall[] } = { ...message, toolCalls };
    return restored;
  });
}

function ledgerOf(context: RunMiddlewareContext): ClearingLedger {
  const existing = context.state.get(STATE_KEY);
  if (existing instanceof ClearingLedger) return existing;
  const ledger = new ClearingLedger();
  context.state.set(STATE_KEY, ledger);
  return ledger;
}

function toolCallsOf(message: Message): ToolCall[] | undefined {
  if (message.role !== 'assistant' || !('toolCalls' in message)) return undefined;
  const calls: unknown = message.toolCalls;
  return Array.isArray(calls) ? calls : undefined;
}

interface Candidate {
  readonly index: number;
  readonly inputIndex: number;
  readonly inputTokens: number;
  readonly call: ClearedToolCall;
  readonly clearsInput: boolean;
}

/**
 * Clears the outputs of old tool calls from a run's conversation, see `ClearToolOutputsConfig`.
 * Before a turn whose conversation has `trigger` tokens or more, every tool result but the
 * `keep` most recent ones, those of `exclude`d tools and those the run pins (its `use_skill`,
 * `tool_search` and `write_todos`, see {@link PINNED_TOOL_OUTPUTS}) gets a note in place of its
 * output, once
 * that frees `clearAtLeast` tokens. Each result keeps its message, so every provider still gets
 * a result for each tool call. The run goes on with the cleared conversation, so a cleared
 * output is not counted again, and `restoreClearedOutputs` gives the outputs back in what outlives
 * the run. `onBeforeClear` hears of the calls the run made itself: outputs read from memory are in
 * memory already. The middleware answers `recall_tool_output` from the outputs it cleared in the
 * run, and the tool reads memory for the others.
 *
 * The Cogitator adds it from `context.clearToolOutputs`, before compaction, with the
 * `recall_tool_output` tool. To use it on one agent, add it to the agent's `middleware` and
 * `recallToolOutputTool()` to its tools.
 */
export function clearToolOutputsMiddleware(config: ClearToolOutputsConfig = {}): RunMiddleware {
  const parsed = optionsSchema.safeParse(config);
  if (!parsed.success) {
    throw new CogitatorError({
      message: `Invalid context.clearToolOutputs: ${z.prettifyError(parsed.error)}`,
      code: ErrorCode.VALIDATION_ERROR,
    });
  }
  const { trigger, keep, clearInputs, clearAtLeast, cacheAware } = parsed.data;
  const exclude = new Set(parsed.data.exclude);
  const onBeforeClear = config.onBeforeClear;

  const candidatesIn = (
    messages: readonly Message[],
    pinned: ReadonlyMap<string, number> | undefined
  ): Candidate[] => {
    const calls = new Map<string, ToolCall>();
    const positions = new Map<string, number>();
    const results: number[] = [];
    messages.forEach((message, index) => {
      for (const call of toolCallsOf(message) ?? []) {
        calls.set(call.id, call);
        positions.set(call.id, index);
      }
      if (message.role === 'tool' && message.toolCallId !== undefined) results.push(index);
    });
    const nameOf = (message: Message) =>
      message.name ??
      (message.toolCallId === undefined ? undefined : calls.get(message.toolCallId)?.name) ??
      '';
    const kept = pinnedIndexes(messages, results, nameOf, pinned);
    const older = keep === 0 ? results : results.slice(0, -keep);
    const candidates: Candidate[] = [];
    for (const index of older) {
      const message = messages[index];
      const toolCallId = message?.toolCallId;
      if (!message || toolCallId === undefined || kept.has(index)) continue;
      const note = clearedOutputNote(toolCallId);
      if (message.content === note) continue;
      const call = calls.get(toolCallId);
      const toolName = nameOf(message);
      if (exclude.has(toolName)) continue;
      const outputTokens =
        countMessageTokens(message) - countMessageTokens({ ...message, content: note });
      if (outputTokens <= 0) continue;
      const clearsInput = clearInputs && call !== undefined && !isClearedArguments(call.arguments);
      const inputTokens = clearsInput
        ? countToolCallsTokens([call]) -
          countToolCallsTokens([{ ...call, arguments: clearedArguments() }])
        : 0;
      candidates.push({
        index,
        inputIndex: positions.get(toolCallId) ?? index,
        inputTokens,
        call: {
          toolCallId,
          toolName,
          arguments: call?.arguments ?? {},
          output: message.content,
          tokens: outputTokens + Math.max(inputTokens, 0),
        },
        clearsInput,
      });
    }
    return candidates;
  };

  return {
    name: 'cogitator:clear-tool-outputs',
    async beforeModel({ messages, model }, context) {
      const cache = cacheAware ? clearingCache(context.state) : undefined;
      const ledger = ledgerOf(context);
      ledger.minimum = clearAtLeast;
      ledger.select = (current) => candidatesIn(current, pinnedOf(context));
      const tokens = countMessagesTokens([...messages]);
      if (tokens < trigger && !ledger.requested.size) return;
      const eligible = ledger.select(messages);
      const selected = eligible.filter(({ call }) => ledger.requested.has(call.toolCallId));
      if (selected.length !== ledger.requested.size) {
        ledger.requested.clear();
        for (const { call } of selected) ledger.requested.add(call.toolCallId);
      }
      let candidates = tokens < trigger ? selected : eligible;
      const savings = (batch: Candidate[]) =>
        batch.reduce((sum, candidate) => sum + candidate.call.tokens, 0);
      let tokensFreed = savings(candidates);
      if (candidates.length === 0 || tokensFreed < clearAtLeast) return;

      if (cache && cacheAware && tokens >= trigger) {
        const edits = candidates.flatMap(
          ({ index, call, clearsInput, inputIndex, inputTokens }) => [
            { index, saved: call.tokens - Math.max(inputTokens, 0) },
            ...(clearsInput ? [{ index: inputIndex, saved: Math.max(inputTokens, 0) }] : []),
          ]
        );
        if (
          !cache.consider(
            model,
            messages,
            tokens,
            edits,
            cacheAware === true ? 4 : cacheAware.expectedTurns
          )
        ) {
          candidates = selected;
          tokensFreed = savings(candidates);
          if (!candidates.length || tokensFreed < clearAtLeast) return;
          cache.manual();
        }
      }
      const ownCalls = candidates
        .filter((candidate) => ledger.ran.has(candidate.call.toolCallId))
        .map((candidate) => candidate.call);
      if (ownCalls.length > 0) {
        await onBeforeClear?.({ calls: ownCalls, tokens, tokensFreed, model }, context);
      }

      const cleared = [...messages];
      const inputsToClear = new Set<string>();
      for (const candidate of candidates) {
        const message = messages[candidate.index];
        if (!message) continue;
        const { toolCallId, output } = candidate.call;
        cleared[candidate.index] = { ...message, content: clearedOutputNote(toolCallId) };
        ledger.held.set(toolCallId, output);
        if (candidate.clearsInput) inputsToClear.add(toolCallId);
      }
      if (inputsToClear.size > 0) {
        cleared.forEach((message, index) => {
          const calls = toolCallsOf(message);
          if (!calls?.some((call) => inputsToClear.has(call.id))) return;
          const toolCalls = calls.map((call) => {
            if (!inputsToClear.has(call.id)) return call;
            ledger.heldArguments.set(call.id, call.arguments);
            return { ...call, arguments: clearedArguments() };
          });
          const replaced: Message & { toolCalls: ToolCall[] } = { ...message, toolCalls };
          cleared[index] = replaced;
        });
      }

      ledger.cleared += candidates.length;
      ledger.requested.clear();
      ledger.tokensFreed += tokensFreed;
      ledger.clearings += 1;
      getLogger().debug('Cleared tool outputs', {
        runId: context.runId,
        cleared: candidates.length,
        tokensFreed,
        tokens,
      });
      return { messages: cleared };
    },
    async wrapToolCall(call, next, context) {
      ledgerOf(context).ran.add(call.toolCall.id);
      if (!isRecallToolOutput(call.tool)) return next(call);
      const toolCallId = recalledCallId(call.args);
      const held = toolCallId === undefined ? undefined : ledgerOf(context).held.get(toolCallId);
      if (held === undefined) return next(call);
      return { callId: call.toolCall.id, name: call.toolCall.name, result: outputContent(held) };
    },
  };
}
