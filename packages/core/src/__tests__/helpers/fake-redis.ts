import type { RedisClientLike } from '@cogitator-ai/types';

/**
 * The commands of Redis the tool cache uses, in process. Entries expire by `Date.now()`, so a test
 * with a fake clock moves them on, and `scan` hands out `COUNT` keys a page
 */
export class FakeRedis implements RedisClientLike {
  readonly strings = new Map<string, { value: string; expiresAt: number }>();
  readonly sortedSets = new Map<string, Map<string, number>>();
  private readonly scans = new Map<string, string[]>();
  private nextScan = 1;

  private read(key: string): string | null {
    const kept = this.strings.get(key);
    if (!kept) return null;
    if (kept.expiresAt > Date.now()) return kept.value;
    this.strings.delete(key);
    return null;
  }

  private add(key: string, amount: number): number {
    const next = Number(this.read(key) ?? '0') + amount;
    this.strings.set(key, { value: String(next), expiresAt: Infinity });
    return next;
  }

  /** Every key there is now */
  keys(): string[] {
    return [...this.strings.keys()]
      .filter((key) => this.read(key) !== null)
      .concat(...this.sortedSets.keys());
  }

  async get(key: string) {
    return this.read(key);
  }

  async setex(key: string, seconds: number, value: string) {
    if (!Number.isInteger(seconds) || seconds < 1) throw new Error('ERR invalid expire time');
    this.strings.set(key, { value, expiresAt: Date.now() + seconds * 1000 });
    return 'OK';
  }

  async del(...keys: string[]) {
    return keys.filter((key) => {
      const existed = this.read(key) !== null || this.sortedSets.has(key);
      this.strings.delete(key);
      this.sortedSets.delete(key);
      return existed;
    }).length;
  }

  async mget(...keys: string[]) {
    if (keys.length === 0) throw new Error('ERR wrong number of arguments');
    return keys.map((key) => this.read(key));
  }

  async zadd(key: string, score: number, member: string) {
    const set = this.sortedSets.get(key) ?? new Map<string, number>();
    const added = set.has(member) ? 0 : 1;
    this.sortedSets.set(key, set.set(member, score));
    return added;
  }

  async zrange(key: string, start: number, stop: string) {
    const members = [...(this.sortedSets.get(key) ?? [])]
      .sort((a, b) => a[1] - b[1])
      .map(([member]) => member);
    const last = Number(stop);
    return members.slice(start, last < 0 ? members.length + last + 1 : last + 1);
  }

  async zrem(key: string, ...members: string[]) {
    return members.filter((member) => this.sortedSets.get(key)?.delete(member)).length;
  }

  async incr(key: string) {
    return this.add(key, 1);
  }

  async decr(key: string) {
    return this.add(key, -1);
  }

  async exists(...keys: string[]) {
    return keys.filter((key) => this.read(key) !== null).length;
  }

  async scan(
    cursor: number | string,
    _match: 'MATCH',
    pattern: string,
    _count: 'COUNT',
    count: number | string
  ): Promise<[cursor: string, keys: string[]]> {
    const prefix = pattern.replace(/\*$/, '');
    const left =
      String(cursor) === '0'
        ? this.keys().filter((key) => key.startsWith(prefix))
        : (this.scans.get(String(cursor)) ?? []);
    const page = left.splice(0, Number(count));
    if (left.length === 0) return ['0', page];
    const next = String(this.nextScan++);
    this.scans.set(next, left);
    return [next, page];
  }
}
