import { createHash } from 'node:crypto';
import { countMessageTokens, countTokens } from '@cogitator-ai/memory';
import type { ModelPricing } from '@cogitator-ai/models';
import type { ChatRequest, ChatUsage, Message } from '@cogitator-ai/types';

const KEY = 'cogitator:clearing-cache';

interface Snapshot {
  route: string;
  tools: string;
  messages: string[];
}

interface Estimate {
  price: ModelPricing;
  cached: number;
  writePrice: number;
  remainingTurns: number;
  pressureAt: number;
  model: string;
}

interface Edit {
  index: number;
  saved: number;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

function commonLength(before: string[], after: string[]): number {
  let index = 0;
  while (index < before.length && before[index] === after[index]) index++;
  return index;
}

/**
 * A run's last successful prompt, as digests only. Positions and prices are estimates:
 * the backend can format messages differently, evict entries or have a shorter cache TTL.
 */
class ClearingCache {
  private previous?: Snapshot;
  private estimate?: Estimate;
  private decision: Record<string, number | string> = {};

  manual(): void {
    this.decision = { 'context.cache.decision': 'manual' };
  }

  consider(
    model: string,
    messages: readonly Message[],
    tokens: number,
    edits: Edit[],
    expectedTurns: number
  ): boolean {
    this.decision = {};
    const prior = this.previous;
    const estimate = this.estimate;
    if (!prior || model !== estimate?.model) return true;
    if (tokens >= estimate.pressureAt) {
      this.decision = { 'context.cache.decision': 'pressure' };
      return true;
    }
    const { price, cached, writePrice } = estimate;
    const read = price.inputCached;
    if (read === undefined || read < 0 || read >= writePrice || cached <= 0) return true;

    let first = messages.length;
    let reusable = 0;
    let savedCached = 0;
    let savedTotal = 0;
    const savings = new Map<number, number>();
    for (const edit of edits) {
      first = Math.min(first, edit.index);
      savedTotal += edit.saved;
      savings.set(edit.index, (savings.get(edit.index) ?? 0) + edit.saved);
    }
    for (
      let i = 0, start = 0;
      i < prior.messages.length && i < messages.length && start < cached;
      i++
    ) {
      try {
        if (prior.messages[i] !== digest(messages[i])) break;
      } catch {
        return true;
      }
      const size = countMessageTokens(messages[i]);
      const end = start + size;
      if (i >= first) {
        reusable += Math.min(size, cached - start);
        savedCached += Math.max(0, (savings.get(i) ?? 0) - Math.max(0, end - cached));
      }
      start = end;
    }
    if (reusable <= 0) return true;
    const turns = Math.min(expectedTurns, estimate.remainingTurns);
    const reprice = (reusable - savedCached) * (writePrice - read);
    const saving = savedTotal * read * turns + (savedTotal - savedCached) * (writePrice - read);
    const clear = reprice <= saving;
    this.decision = {
      'context.cache.decision': clear ? 'clear' : 'wait',
      'context.cache.reprice_usd': reprice / 1_000_000,
      'context.cache.saving_usd': saving / 1_000_000,
      'context.cache.edit_index': first,
    };
    return clear;
  }

  observe(
    request: ChatRequest,
    usage: ChatUsage,
    route: string,
    settings: (schemaTokens: number) => Omit<Estimate, 'cached' | 'writePrice'> | undefined
  ): Record<string, number | string> {
    const prior = this.previous;
    const tools = digest(request.tools ?? []);
    const messages = request.messages.map(digest);
    const attrs = prior && prior.route !== route ? {} : this.decision;
    this.decision = {};
    this.previous = { route, tools, messages };
    this.estimate = undefined;
    if (prior) {
      const common = commonLength(prior.messages, messages);
      if (prior.route !== route) attrs['context.cache.change'] = 'model';
      else if (prior.tools !== tools) attrs['context.cache.change'] = 'tools';
      else if (common < prior.messages.length) {
        attrs['context.cache.change'] = 'message';
        attrs['context.cache.changed_index'] = common;
      }
    }
    const cached = Math.min(
      usage.inputTokens,
      (usage.cachedInputTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    );
    if (cached <= 0) return attrs;
    const schemas = request.tools?.length ? countTokens(JSON.stringify(request.tools)) : 0;
    const info = settings(schemas);
    if (!info) return attrs;
    const { price } = info;
    const hourly =
      (usage.cacheWrite1hTokens ?? 0) > 0 || (request.cache && request.cache.ttl === '1h');
    const writePrice =
      (hourly ? price.inputCacheWrite1h : undefined) ?? price.inputCacheWrite ?? price.input;
    this.estimate = { ...info, cached: cached - schemas, writePrice };
    return attrs;
  }
}

export function clearingCache(state: Map<string, unknown>): ClearingCache {
  const current = state.get(KEY);
  if (current instanceof ClearingCache) return current;
  const cache = new ClearingCache();
  state.set(KEY, cache);
  return cache;
}

export function cacheAttributes(
  state: Map<string, unknown>,
  ...args: Parameters<ClearingCache['observe']>
): Record<string, number | string> {
  const cache = state.get(KEY);
  if (!(cache instanceof ClearingCache)) return {};
  try {
    return cache.observe(...args);
  } catch {
    state.delete(KEY);
    return {};
  }
}
