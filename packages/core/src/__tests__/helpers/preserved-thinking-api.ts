import { createHash } from 'node:crypto';
import { stableStringify } from '../../cache/cache-key';

type Block = Record<string, unknown> & { type: string };
interface Turn {
  role: string;
  content: string | Block[];
}

export interface PreservedThinkingRequest {
  system?: string | Block[];
  tools?: unknown[];
  messages: Turn[];
}

export class ThinkingRejected extends Error {
  readonly status = 400;
}

const isThinking = (block: Block) =>
  block.type === 'thinking' || block.type === 'redacted_thinking';

function blocksOf(content: string | Block[]): Block[] {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  return blocks.map(({ cache_control: _cache, ...block }) => block as Block);
}

/**
 * The prefix check of the Claude models with preserved thinking, as Anthropic documents it: a
 * thinking block is valid while `system`, `tools` and everything before it, other thinking aside,
 * are as they were when the model wrote it, and the thinking block before it is the same one,
 * unless it is the first one sent
 */
export class PreservedThinkingApi {
  readonly requests: PreservedThinkingRequest[] = [];
  rejected = 0;

  /** The signature of a thinking block written after `request` */
  sign(request: PreservedThinkingRequest): string {
    const { before, last } = this.walk(request);
    return `${this.hash(before)}.${this.hash(last ?? 'none')}`;
  }

  /** Takes a request, or rejects it with the API's own 400 */
  accept(request: PreservedThinkingRequest): void {
    this.requests.push(structuredClone(request));
    const failed = this.walk(request).failed;
    if (failed === undefined) return;
    this.rejected += 1;
    throw new ThinkingRejected(
      `400 ${failed}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation.`
    );
  }

  /** How many thinking blocks `request` carries */
  static thinkingIn(request: PreservedThinkingRequest): number {
    return request.messages.flatMap((turn) => blocksOf(turn.content)).filter(isThinking).length;
  }

  private walk(request: PreservedThinkingRequest) {
    const system = blocksOf(request.system ?? '').map((block) => block.text);
    const before: unknown[] = [system.join(''), request.tools ?? []];
    let last: string | undefined;
    let failed: string | undefined;
    request.messages.forEach((turn, at) => {
      before.push(turn.role);
      blocksOf(turn.content).forEach((block, index) => {
        if (!isThinking(block)) {
          before.push(block);
          return;
        }
        const signature = String(block.signature ?? block.data);
        const [prefix, previous] = signature.split('.');
        const sameThinking = last === undefined || previous === this.hash(last);
        if (prefix !== this.hash(before) || !sameThinking) {
          failed ??= `messages.${at}.content.${index}`;
        }
        last = signature;
      });
    });
    if (request.messages.at(-1)?.role !== 'assistant') before.push('assistant');
    return { before, last, failed };
  }

  private hash(value: unknown): string {
    return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 12);
  }
}
