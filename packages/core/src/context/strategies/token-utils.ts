import type { Message, ToolCall } from '@cogitator-ai/types';
import { safeJson } from '../../observability/genai';

const CHARS_PER_TOKEN = 4;
const MESSAGE_OVERHEAD = 4;
const TOOL_CALL_OVERHEAD = 8;

function getTextContent(content: Message['content']): string {
  if (typeof content === 'string') {
    return content;
  }
  return content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join(' ');
}

export function countTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function countToolCallTokens({ name, arguments: args }: ToolCall): number {
  return TOOL_CALL_OVERHEAD + countTokens(name) + countTokens(safeJson(args ?? {}));
}

/** The tokens a message takes, about: its text and the tool calls it makes */
export function countMessageTokens(message: Message): number {
  const { toolCalls } = message as Message & { toolCalls?: ToolCall[] };
  return (
    countTokens(getTextContent(message.content)) +
    MESSAGE_OVERHEAD +
    (toolCalls ?? []).reduce((sum, call) => sum + countToolCallTokens(call), 0)
  );
}

export function countMessagesTokens(messages: Message[]): number {
  return messages.reduce((sum, msg) => sum + countMessageTokens(msg), 0);
}
