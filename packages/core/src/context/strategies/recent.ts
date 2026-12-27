import type { ContentPart, Message } from '@cogitator-ai/types';
import { countMessagesTokens, countMessageTokens, countTokens } from './token-utils';

/** A conversation split into what is summarized or dropped and what stays as it is */
export interface SplitConversation {
  older: Message[];
  recent: Message[];
}

/**
 * Splits `conversation` (no system messages) into its newest messages, about `count` of them, and
 * everything older. The recent part never starts between a tool call and its results, and opens
 * with what the user said, as providers want it: when it starts in the middle of a turn, the
 * question of that turn comes first, so the model never loses the one it works on. While it takes
 * more than `budget` tokens its oldest exchanges move to the older part, and when the question and
 * the last exchange alone are over the budget, their longest texts are cut. A budget too small to
 * leave each of them some text keeps the question alone, and one too small for that cuts nothing:
 * the provider then says what is wrong, where an emptied question would go unnoticed.
 */
export function splitRecent(
  conversation: readonly Message[],
  count: number,
  budget: number
): SplitConversation {
  const starts = exchangeStarts(conversation);
  const newest = starts.at(-1) ?? 0;
  const from = Math.max(0, conversation.length - count);
  let start = starts.filter((at) => at <= from).at(-1) ?? 0;
  let split = splitAt(conversation, start);
  while (start < newest && countMessagesTokens(split.recent) > budget) {
    start = starts.find((at) => at > start) ?? newest;
    split = splitAt(conversation, start);
  }
  const { older, recent } = split;
  const cut = cutToFit(recent, budget);
  if (cut) return { older, recent: cut };
  const [question, ...exchange] = recent;
  const alone = question?.role === 'user' ? cutToFit([question], budget) : undefined;
  return alone ? { older: [...older, ...exchange], recent: alone } : { older, recent };
}

function splitAt(conversation: readonly Message[], start: number): SplitConversation {
  const roles = conversation.slice(0, start + 1).map((message) => message.role);
  const question = roles.lastIndexOf('user');
  const asked = question !== -1 && question < start ? [conversation[question]] : [];
  return {
    older: conversation.slice(0, start).filter((message) => !asked.includes(message)),
    recent: [...asked, ...conversation.slice(start)],
  };
}

/** Where each exchange begins: a message, or an assistant's tool calls with all their results */
function exchangeStarts(conversation: readonly Message[]): number[] {
  return conversation.flatMap((message, index) => (message.role === 'tool' ? [] : [index]));
}

/**
 * `messages` with the texts of the longest ones cut until all take at most `budget` tokens. Every
 * message keeps the same share at least, so ten long tool results are cut alike and a short
 * question stays whole. Undefined when they do not fit without a message losing all of its text.
 */
function cutToFit(messages: Message[], budget: number): Message[] | undefined {
  if (countMessagesTokens(messages) <= budget) return messages;
  let left = budget;
  let share = 0;
  const sizes = messages.map(countMessageTokens).sort((a, b) => a - b);
  for (const [index, size] of sizes.entries()) {
    share = Math.floor(left / (sizes.length - index));
    if (size > share) break;
    left -= size;
  }
  const cut = messages.map((message) =>
    countMessageTokens(message) > share ? cutMessage(message, share) : message
  );
  const fits =
    countMessagesTokens(cut) <= budget &&
    cut.every((message, index) => hasText(message) || !hasText(messages[index]));
  return fits ? cut : undefined;
}

function hasText({ content }: Message): boolean {
  if (typeof content === 'string') return content !== '';
  return content.some((part) => part.type === 'text' && part.text !== '');
}

/** `message` with its text cut to take at most `maxTokens` tokens, its images kept */
function cutMessage(message: Message, maxTokens: number): Message {
  let left = Math.max(0, maxTokens - countMessageTokens({ ...message, content: '' }));
  if (typeof message.content === 'string') {
    return { ...message, content: cutText(message.content, left) };
  }
  const content = message.content.flatMap((part): ContentPart[] => {
    if (part.type !== 'text') return [part];
    const text = cutText(part.text, left);
    left -= countTokens(`${text} `);
    return text ? [{ ...part, text }] : [];
  });
  return { ...message, content };
}

const ELLIPSIS = '...';
const CHARS_PER_TOKEN = 4;

function cutText(text: string, maxTokens: number): string {
  if (countTokens(text) <= maxTokens) return text;
  const chars = maxTokens * CHARS_PER_TOKEN - ELLIPSIS.length;
  return chars > 0 ? `${text.slice(0, chars)}${ELLIPSIS}` : '';
}
