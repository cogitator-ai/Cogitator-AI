import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { DurableRunStore, RunCheckpointStore, RunResult } from '@cogitator-ai/types';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { tool } from '../tool';
import { InMemoryDurableRunStore } from '../cogitator/durable-stores';
import { InMemoryRunCheckpointStore } from '../cogitator/run-checkpoints';
import { answer, callTools, deferred, scriptedBackend } from './helpers/scripted-backend';

const THREAD = 'order';
const LEASE_MS = 60_000;
const forever = new Promise<never>(() => undefined);

/** Dies at its `at`th write to a store: before the write lands or right after */
interface Crash {
  at: number;
  lands: boolean;
}

/**
 * The stores of an order run and what its tools did, shared by the processes that take it on in
 * turn. A process that died writes nothing and runs no tool any more
 */
function world() {
  const runs = new InMemoryDurableRunStore();
  const pauses = new InMemoryRunCheckpointStore();
  const effects: string[] = [];
  const unknown: string[] = [];

  function start(crash?: Crash) {
    const died = deferred();
    let dead = false;
    let writes = 0;
    const write = async <T>(land: () => Promise<T>): Promise<T> => {
      if (dead) return forever;
      if (++writes !== crash?.at) return land();
      if (crash.lands) await land();
      dead = true;
      died.resolve();
      return forever;
    };
    const store: DurableRunStore = {
      acquire: (...args) => write(() => runs.acquire(...args)),
      renew: (...args) => write(() => runs.renew(...args)),
      release: (...args) => write(() => runs.release(...args)),
      save: (...args) => write(() => runs.save(...args)),
      append: (...args) => write(() => runs.append(...args)),
      delete: (...args) => write(() => runs.delete(...args)),
      load: (...args) => runs.load(...args),
      list: (...args) => runs.list(...args),
    };
    const runCheckpoints: RunCheckpointStore = {
      save: (...args) => write(() => pauses.save(...args)),
      delete: (...args) => write(() => pauses.delete(...args)),
      load: (...args) => pauses.load(...args),
    };
    const { backend } = scriptedBackend([
      ({ messages }) => {
        const told = new Map(messages.map((m) => [m.toolCallId, String(m.content)]));
        for (const [id, content] of told) {
          if (id && content.includes('"error"') && !unknown.includes(id)) unknown.push(id);
        }
        if (!told.has('c1')) {
          return callTools([
            { id: 'c1', name: 'charge', arguments: {} },
            { id: 'c2', name: 'ship', arguments: {} },
          ]);
        }
        if (!told.has('c3')) return callTools([{ id: 'c3', name: 'refund', arguments: {} }]);
        return answer('done');
      },
    ]);
    const cog = new Cogitator({
      llm: { backends: { mock: backend } },
      durable: { store, leaseMs: LEASE_MS },
      runCheckpoints,
    });
    const effect = (name: string, requiresApproval = false) =>
      tool({
        name,
        description: name,
        parameters: z.object({}),
        requiresApproval,
        execute: async () => {
          if (dead) return forever;
          effects.push(name);
          return `${name} ok`;
        },
      });
    const agent = new Agent({
      id: 'clerk',
      name: 'clerk',
      model: 'mock/m',
      instructions: 'Handle the order.',
      tools: [effect('charge'), effect('ship'), effect('refund', true)],
    });
    const orDie = (run: Promise<RunResult>): Promise<RunResult | undefined> =>
      Promise.race([run, died.promise.then(() => undefined)]);
    const approve = () => orDie(cog.resume(agent, THREAD, { defaultDecision: { approved: true } }));
    return { cog, agent, orDie, approve, writes: () => writes };
  }

  /** Runs the order in a process that may die, undefined when it did */
  async function first(crash?: Crash) {
    const process = start(crash);
    let result = await process.orDie(
      process.cog.run(process.agent, { input: 'Order 42', threadId: THREAD })
    );
    if (result?.status === 'paused') result = await process.approve();
    void process.cog.close();
    return { result, writes: process.writes() };
  }

  /** Takes the order on in a new process once the lease ran out, wherever the last one left it */
  async function next(): Promise<RunResult | undefined> {
    vi.setSystemTime(Date.now() + LEASE_MS + 1);
    const process = start();
    const { resumed, skipped } = await process.cog.recoverRuns({ agents: [process.agent] });
    expect(skipped).toEqual([]);
    let result: RunResult | undefined;
    if (resumed.length > 0) result = await resumed[0].handle.result;
    else if (!(await process.cog.pausedRun(THREAD))) return undefined;
    if (result === undefined || result.status === 'paused') result = await process.approve();
    await process.cog.close();
    return result;
  }

  return { runs, pauses, effects, unknown, first, next };
}

const WRITES = 31;
const CRASHES = Array.from({ length: WRITES }, (_, index) => index + 1).flatMap((at) =>
  [false, true].map((lands) => ({ at, lands, when: lands ? 'after' : 'before' }))
);

describe('an order whose process dies', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('nowhere does each thing once, in as many writes as the cases below cover', async () => {
    const { first, effects, runs, pauses } = world();
    const { result, writes } = await first();

    expect(result).toMatchObject({ status: 'completed', output: 'done' });
    expect(effects).toEqual(['charge', 'ship', 'refund']);
    expect(writes).toBe(WRITES);
    expect(await runs.list()).toEqual([]);
    expect(await pauses.load(THREAD)).toBeNull();
  });

  it.each(CRASHES)(
    '$when write $at does nothing twice, and the model hears of all that is unsure',
    async ({ at, lands }) => {
      const { first, next, effects, unknown, runs, pauses } = world();

      expect((await first({ at, lands })).result).toBeUndefined();
      const before = [...effects];
      const result = await next();

      if (result === undefined) {
        expect([[], ['charge', 'ship', 'refund']]).toContainEqual(before);
      } else {
        expect(result).toMatchObject({ status: 'completed', output: 'done' });
        const ids = { c1: 'charge', c2: 'ship', c3: 'refund' };
        const unsure = unknown.map((id) => ids[id as keyof typeof ids]);
        expect([...new Set([...effects, ...unsure])].sort()).toEqual(['charge', 'refund', 'ship']);
      }
      expect(effects).toEqual([...new Set(effects)]);
      expect(await runs.list()).toEqual([]);
      expect(await pauses.load(THREAD)).toBeNull();
    }
  );
});
