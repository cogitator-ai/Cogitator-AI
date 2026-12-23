import { createHash, type Hash } from 'node:crypto';
import type { Message, MessageContent, ToolCall, ToolCallReplayState } from '@cogitator-ai/types';
import { stableStringify } from '../cache/cache-key';
import { thinkingBlocksOf, type ClaudeThinkingBlock } from './anthropic-thinking';
import { bindsThinkingToConversation } from './claude-models';

/**
 * What a request holds before some point: `system`, `tools` and the messages, thinking blocks
 * among them, as one running hash
 */
class Conversation {
  private constructor(private readonly hash: Hash) {}

  static startingWith(system: string, tools: unknown): Conversation {
    const conversation = new Conversation(createHash('sha256'));
    conversation.add(system);
    conversation.add(tools);
    return conversation;
  }

  copy(): Conversation {
    return new Conversation(this.hash.copy());
  }

  add(part: unknown): void {
    this.hash.update(`${stableStringify(part)}\n`);
  }

  addContent(content: MessageContent): void {
    const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    for (const part of parts) {
      if (part.type !== 'text' || part.text) this.add(part);
    }
  }

  addCall({ id, name, arguments: args }: ToolCall): void {
    this.add({ id, name, arguments: args });
  }

  digest(): string {
    return this.hash.copy().digest('base64url').slice(0, 22);
  }
}

/** Follows a turn as the model writes it and keeps its thinking with the call it came before. */
export class ThinkingRecorder {
  private items: Record<string, unknown>[] = [];
  private prefix: string | undefined;

  constructor(private readonly conversation?: Conversation) {}

  thinking(item: Record<string, unknown>): void {
    this.prefix = this.conversation?.digest();
    this.conversation?.add(item);
    this.items.push(item);
  }

  text(text: string): void {
    this.conversation?.addContent(text);
  }

  /** The replay state of `call`: the thinking since the call before it, if there was any */
  replayOf(call: ToolCall): ToolCallReplayState | undefined {
    const { items, prefix } = this;
    this.items = [];
    this.prefix = undefined;
    this.conversation?.addCall(call);
    if (items.length === 0) return undefined;
    return { precedingItems: items, ...(prefix && { prefix }) };
  }
}

export interface ThinkingReplayRequest {
  model: string;
  /** The system prompt and the tools as the request sends them, cache marks aside */
  system: string;
  tools: unknown;
  messages: readonly Message[];
  /** Whether thinking goes back at all, false after the API refused it */
  replay: boolean;
}

/** The thinking blocks a request sends back to Claude, see {@link planThinkingReplay}. */
export interface ThinkingReplay {
  /** The blocks that go ahead of `call` */
  blocksOf(call: ToolCall): ClaudeThinkingBlock[];
  /** Blocks of the current tool loop left out, as the conversation before them has changed */
  leftOut: number;
  /** Follows the turn the model answers this request with */
  recorder(): ThinkingRecorder;
}

function toolCallsOf(message: Message): ToolCall[] {
  return (message as Message & { toolCalls?: ToolCall[] }).toolCalls ?? [];
}

/**
 * Decides which thinking blocks of `messages` go back to Claude: those of the turns after the
 * last user message, the current tool loop. A model with preserved thinking also rejects a block
 * once anything before it has changed (a cleared tool output, a compacted turn, another system
 * prompt or tool list), so each block is kept with a hash of what came before it and is sent only
 * while that still matches. A block with no hash, from before they were kept or from a model that
 * does not bind its thinking, is left out for such a model.
 */
export function planThinkingReplay(request: ThinkingReplayRequest): ThinkingReplay {
  const { messages, replay } = request;
  const lastUser = messages.map((message) => message.role).lastIndexOf('user');
  const blocks = new Map<ToolCall, ClaudeThinkingBlock[]>();
  const blocksOf = (call: ToolCall) => blocks.get(call) ?? [];

  if (!bindsThinkingToConversation(request.model)) {
    if (replay) {
      for (const call of messages.slice(lastUser + 1).flatMap(toolCallsOf)) {
        blocks.set(call, thinkingBlocksOf(call));
      }
    }
    return { blocksOf, leftOut: 0, recorder: () => new ThinkingRecorder() };
  }

  let conversation = Conversation.startingWith(request.system, request.tools);
  let leftOut = 0;
  const addThinking = (call: ToolCall) => {
    const candidates = thinkingBlocksOf(call);
    if (candidates.length === 0) return;
    const ahead = conversation.copy();
    let prefix = '';
    for (const block of candidates) {
      prefix = ahead.digest();
      ahead.add(block);
    }
    if (prefix !== call.replay?.prefix) {
      leftOut += candidates.length;
      return;
    }
    conversation = ahead;
    blocks.set(call, candidates);
  };

  for (const [index, message] of messages.entries()) {
    if (message.role === 'system') continue;
    conversation.add(message.role);
    if (message.role === 'tool') conversation.add(message.toolCallId ?? '');
    const calls = message.role === 'assistant' ? toolCallsOf(message) : [];
    calls.forEach((call, position) => {
      if (replay && index > lastUser) addThinking(call);
      if (position === 0) conversation.addContent(message.content);
      conversation.addCall(call);
    });
    if (calls.length === 0) conversation.addContent(message.content);
  }

  return {
    blocksOf,
    leftOut,
    recorder: () => {
      const answer = conversation.copy();
      answer.add('assistant');
      return new ThinkingRecorder(answer);
    },
  };
}
