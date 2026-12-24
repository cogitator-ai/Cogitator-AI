import type { ChatRequest, Message, ToolCall } from '@cogitator-ai/types';
import { lateContentOf } from '../utils/late-results';
import { supportsAsyncTools } from './claude-models';

/** Anthropic's tool to wait for calls that still run, which a request with late results declares */
export const ANTHROPIC_WAIT_TOOL = 'wait_20261101';

/** A message as the Anthropic backend sends it, with the `status` of its `tool_result` */
export type SentMessage = Message & { toolStatus?: 'running' | 'failed' };

/**
 * The messages of `request` with the results of background calls as Claude's API has them: the
 * first answer of a call marked `running`, its result a `tool_result` of a later message instead
 * of a notice in the user's name. A result that came before the model said anything more takes the
 * place of the first answer, as the API takes one result per call and turn.
 *
 * The notices stay for a model without late results, for a request that does not declare the
 * `wait` tool, which the API requires with them, and for a call whose tool is no longer declared.
 */
export function withLateToolResults(request: ChatRequest, model: string): readonly SentMessage[] {
  const { messages, tools = [] } = request;
  if (!messages.some((message) => message.running)) return messages;
  const waits = tools.some((tool) => tool.providerTypes?.anthropic === ANTHROPIC_WAIT_TOOL);
  if (!waits || !supportsAsyncTools(model)) return messages;

  const own = new Set(
    tools.filter((tool) => tool.providerTypes?.anthropic === undefined).map((tool) => tool.name)
  );
  const names = new Map(
    messages.flatMap((message) => toolCallsOf(message).map((call) => [call.id, call.name] as const))
  );
  const lateAt = new Map<string, number>();
  messages.forEach((message, index) => {
    if (message.lateResult) lateAt.set(message.lateResult.callId, index);
  });

  const sent: (SentMessage | undefined)[] = [...messages];
  messages.forEach((message, index) => {
    const id = message.toolCallId;
    if (!message.running || id === undefined || !own.has(names.get(id) ?? '')) return;
    const at = lateAt.get(id);
    const late = at === undefined ? undefined : messages[at];
    if (at === undefined || !late || at < index) {
      sent[index] = { ...message, toolStatus: 'running' };
      return;
    }
    const result: SentMessage = {
      role: 'tool',
      content: lateContentOf(late) ?? late.content,
      toolCallId: id,
      ...(message.name !== undefined && { name: message.name }),
      ...(late.cacheBreakpoint && { cacheBreakpoint: true }),
      ...(late.lateResult?.failed && { toolStatus: 'failed' as const }),
    };
    if (messages.slice(index, at).some((between) => between.role === 'assistant')) {
      sent[index] = { ...message, toolStatus: 'running' };
      sent[at] = result;
    } else {
      sent[index] = result;
      sent[at] = undefined;
    }
  });
  return resultsFirst(sent.filter((message) => message !== undefined));
}

/** `messages` with the tool results of each user turn before its text, as the API wants them */
function resultsFirst(messages: readonly SentMessage[]): SentMessage[] {
  const ordered: SentMessage[] = [];
  let text: SentMessage[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      ordered.push(message);
      continue;
    }
    if (message.role === 'assistant') {
      ordered.push(...text, message);
      text = [];
      continue;
    }
    text.push(message);
  }
  return [...ordered, ...text];
}

function toolCallsOf(message: Message): ToolCall[] {
  if (!('toolCalls' in message) || !Array.isArray(message.toolCalls)) return [];
  return message.toolCalls as ToolCall[];
}
