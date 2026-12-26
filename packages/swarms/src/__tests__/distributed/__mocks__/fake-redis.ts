import { EventEmitter } from 'node:events';
import type { SwarmRedis } from '../../../distributed/redis-connection';

/** The state several fake clients share, like the nodes of a swarm share one Redis server */
export class FakeRedisServer {
  readonly strings = new Map<string, string>();
  readonly lists = new Map<string, string[]>();
  readonly sets = new Map<string, Set<string>>();
  readonly expirations = new Map<string, number>();
  readonly deleted: string[] = [];
  readonly clients: FakeRedis[] = [];
  /** Every command sent, in order */
  readonly commands: string[] = [];
  /** Called with everything pushed to a list, such as a worker taking jobs */
  onPush?: (key: string, value: string) => void;
  /** Commands that fail, by name, and how often they still do */
  readonly failing = new Map<string, number>();

  client(): FakeRedis {
    return new FakeRedis(this);
  }

  keys(): string[] {
    return [...this.strings.keys(), ...this.lists.keys(), ...this.sets.keys()];
  }

  list(key: string): string[] {
    let list = this.lists.get(key);
    if (!list) {
      list = [];
      this.lists.set(key, list);
    }
    return list;
  }

  publish(channel: string, message: string): number {
    let receivers = 0;
    for (const client of this.clients) {
      if (client.channels.has(channel)) {
        receivers++;
        client.emit('message', channel, message);
      }
      for (const pattern of client.patterns) {
        if (!channel.startsWith(pattern.replace(/\*$/, ''))) continue;
        receivers++;
        client.emit('pmessage', pattern, channel, message);
      }
    }
    return receivers;
  }
}

/** The part of an ioredis client the swarm uses, over a server in memory */
export class FakeRedis extends EventEmitter {
  status = 'wait';
  readonly channels = new Set<string>();
  readonly patterns = new Set<string>();

  constructor(readonly server: FakeRedisServer) {
    super();
    server.clients.push(this);
  }

  duplicate(): FakeRedis {
    return new FakeRedis(this.server);
  }

  async subscribe(channel: string): Promise<void> {
    this.run('subscribe');
    this.channels.add(channel);
  }

  async unsubscribe(): Promise<void> {
    this.run('unsubscribe');
    this.channels.clear();
  }

  async psubscribe(pattern: string): Promise<void> {
    this.run('psubscribe');
    this.patterns.add(pattern);
  }

  async punsubscribe(): Promise<void> {
    this.run('punsubscribe');
    this.patterns.clear();
  }

  async publish(channel: string, message: string): Promise<number> {
    this.run('publish');
    return this.server.publish(channel, message);
  }

  async get(key: string): Promise<string | null> {
    this.run('get');
    return this.server.strings.get(key) ?? null;
  }

  async set(key: string, value: string, mode?: string): Promise<'OK' | null> {
    this.run('set');
    if (mode === 'NX' && this.server.strings.has(key)) return null;
    this.server.strings.set(key, value);
    return 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    this.run('del');
    let count = 0;
    for (const key of keys) {
      this.server.deleted.push(key);
      if (this.server.strings.delete(key)) count++;
      if (this.server.lists.delete(key)) count++;
    }
    return count;
  }

  async rpush(key: string, value: string): Promise<number> {
    this.run('rpush');
    const length = this.server.list(key).push(value);
    this.server.onPush?.(key, value);
    return length;
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    this.run('lrange');
    const list = this.server.lists.get(key) ?? [];
    return list.slice(start, stop === -1 ? undefined : stop + 1);
  }

  async lrem(key: string, _count: number, value: string): Promise<number> {
    this.run('lrem');
    const list = this.server.lists.get(key) ?? [];
    const kept = list.filter((item) => item !== value);
    this.server.lists.set(key, kept);
    return list.length - kept.length;
  }

  async scan(_cursor: string, _match: string, pattern: string): Promise<[string, string[]]> {
    this.run('scan');
    const prefix = pattern.replace(/\*$/, '');
    return ['0', this.server.keys().filter((key) => key.startsWith(prefix))];
  }

  /** What the two Lua scripts of the swarm do: a blackboard write (3 keys) and an event push */
  async eval(_script: string, numKeys: number, ...args: string[]): Promise<number> {
    this.run('eval');
    return numKeys === 3 ? this.writeSection(args) : this.pushAndTrim(args);
  }

  pipeline() {
    const commands: (() => void)[] = [];
    const pipeline = {
      pexpire: (key: string, ms: number) => {
        commands.push(() => this.server.expirations.set(key, ms));
        return pipeline;
      },
      sadd: (key: string, member: string) => {
        commands.push(() => {
          const set = this.server.sets.get(key) ?? new Set<string>();
          this.server.sets.set(key, set.add(member));
        });
        return pipeline;
      },
      exec: async () => {
        for (const command of commands) command();
        return [];
      },
    };
    return pipeline;
  }

  async quit(): Promise<string> {
    this.run('quit');
    this.disconnect();
    return 'OK';
  }

  disconnect(): void {
    this.status = 'end';
    this.channels.clear();
    this.patterns.clear();
  }

  /** Like ioredis, a waiting client connects for its first command and a closed one refuses all */
  private run(command: string): void {
    if (this.status === 'end') throw new Error('Connection is closed.');
    this.status = 'ready';
    this.server.commands.push(command);
    const failures = this.server.failing.get(command) ?? 0;
    if (failures === 0) return;
    this.server.failing.set(command, failures - 1);
    throw new Error(`redis cannot ${command}`);
  }

  private writeSection(args: string[]): number {
    const [sectionKey, historyKey, channel, section, notification, entry, , sender] = args;
    const current = this.server.strings.get(sectionKey);
    const version = current ? (JSON.parse(current) as { version: number }).version + 1 : 1;
    const stamped = (json: string, extra: object = {}) =>
      JSON.stringify({ ...(JSON.parse(json) as object), version, ...extra });
    this.server.strings.set(sectionKey, stamped(section));
    if (entry) this.server.list(historyKey).push(stamped(entry));
    this.server.publish(channel, stamped(notification, { _sid: sender }));
    return version;
  }

  private pushAndTrim([key, maxEvents, value]: string[]): number {
    const list = this.server.list(key);
    list.push(value);
    list.splice(0, Math.max(0, list.length - Number(maxEvents)));
    return 1;
  }
}

export function asRedis(client: FakeRedis): SwarmRedis {
  return client as unknown as SwarmRedis;
}

/** Resolves once every command sent so far has been answered */
export function redisIdle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
