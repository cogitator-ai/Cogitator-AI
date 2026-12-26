import { afterEach, describe, expect, it } from 'vitest';
import type { BridgeAdapter, HealthCheck } from '../adapter';
import { hostedAdapter } from '../adapters/hosted';
import {
  adapterConformanceCases,
  type AdapterConformanceTarget,
  type AdapterScenario,
} from '../testing/conformance';
import { socketDir } from './helpers';

const folders: (() => void)[] = [];

afterEach(() => {
  for (const remove of folders.splice(0)) remove();
});

function home(): string {
  const folder = socketDir();
  folders.push(folder.remove);
  return folder.dir;
}

/** Hosted sessions whose agent only remembers what it was told */
function hostedTarget(): AdapterConformanceTarget {
  const heard = new Map<string, string[]>();
  return {
    home,
    cwd: '/work/demo',
    supports: ['createSession', 'liveSessions'],
    create: () =>
      hostedAdapter({
        harness: 'echo',
        steer: true,
        open: ({ sessionId }) => {
          const texts: string[] = [];
          heard.set(sessionId, texts);
          return {
            turn: (text) => {
              texts.push(text);
              let stop = (): void => undefined;
              return {
                result: new Promise<string>((_, reject) => {
                  stop = () => reject(new Error('stopped'));
                }),
                steer: (message) => texts.push(message) > 0,
                abort: () => stop(),
              };
            },
          };
        },
      }),
    received: async (sessionId, needle) => {
      const deadline = Date.now() + 5_000;
      while (!heard.get(sessionId)?.some((text) => text.includes(needle))) {
        if (Date.now() > deadline) throw new Error(`The session never got "${needle}"`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
}

describe('the adapter contract, kept by hosted sessions', () => {
  for (const conformance of adapterConformanceCases(hostedTarget())) {
    it.skipIf(conformance.skip !== undefined)(conformance.name, () => conformance.run());
  }

  it('skips the cases of what the adapter does not claim, with the reason', () => {
    const cases = adapterConformanceCases({
      ...hostedTarget(),
      skip: { 'delivers-a-letter': 'covered elsewhere' },
    });

    expect(Object.fromEntries(cases.map((entry) => [entry.name, entry.skip]))).toEqual({
      'declares-itself': undefined,
      'starts-a-session': undefined,
      'delivers-a-letter': 'covered elsewhere',
      'lists-its-sessions': undefined,
      'identifies-its-sessions': 'the adapter has no identify',
      'reports-health': 'the adapter has no health',
    });
  });

  describe('kept by an adapter that only delivers', () => {
    const heard = new Map<string, string[]>();
    const target: AdapterConformanceTarget = {
      home,
      cwd: '/work/demo',
      supports: [],
      create: () => ({
        harness: 'pager',
        delivery: 'page',
        capabilities: { createSession: false, push: true, steer: false, nativeWindow: true },
        deliver: async ({ agent, letter }) => {
          heard.set(agent.sessionId, [...(heard.get(agent.sessionId) ?? []), letter.text]);
        },
      }),
      openSession: async () => 'pager-1',
      received: async (sessionId, needle) => {
        const deadline = Date.now() + 5_000;
        while (!heard.get(sessionId)?.some((text) => text.includes(needle))) {
          if (Date.now() > deadline) throw new Error(`The session never got "${needle}"`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      },
    };
    const cases = adapterConformanceCases(target);

    for (const conformance of cases) {
      it.skipIf(conformance.skip !== undefined)(conformance.name, () => conformance.run());
    }

    it('checks the delivery to a session the target opened', () => {
      expect(cases.find((entry) => entry.name === 'delivers-a-letter')?.skip).toBeUndefined();
      const without = adapterConformanceCases({ ...target, openSession: undefined });
      expect(without.find((entry) => entry.name === 'delivers-a-letter')?.skip).toBe(
        'the adapter starts no session and the target opens none'
      );
    });
  });

  it('hands the later letter over as another job when the answer of the session closed the first', async () => {
    const heard = new Map<string, string[]>();
    const target: AdapterConformanceTarget = {
      ...hostedTarget(),
      create: () =>
        hostedAdapter({
          harness: 'echo',
          open: ({ sessionId }) => {
            const texts: string[] = [];
            heard.set(sessionId, texts);
            return {
              turn: (text) => {
                texts.push(text);
                return { result: Promise.resolve('Got it') };
              },
            };
          },
        }),
      received: async (sessionId, needle) => {
        const deadline = Date.now() + 5_000;
        while (!heard.get(sessionId)?.some((text) => text.includes(needle))) {
          if (Date.now() > deadline) throw new Error(`The session never got "${needle}"`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      },
    };
    const delivers = adapterConformanceCases(target).find(
      (entry) => entry.name === 'delivers-a-letter'
    );

    await delivers?.run();

    const [texts] = [...heard.values()];
    expect(texts.map((text) => text.split('\n')[0])).toEqual([
      expect.stringMatching(/^\[agent bridge\] job #1 .* \| task from /),
      expect.stringMatching(/^\[agent bridge\] job #2 .* \| task from /),
    ]);
  });

  it('asks a target whose adapter identifies sessions for a process to identify', async () => {
    const target: AdapterConformanceTarget = {
      ...hostedTarget(),
      supports: ['identify'],
      create: () => ({
        harness: 'pager',
        delivery: 'page',
        capabilities: { createSession: false, push: false, steer: false, nativeWindow: false },
        identify: () => undefined,
      }),
    };
    const identifies = adapterConformanceCases(target).find(
      (entry) => entry.name === 'identifies-its-sessions'
    );

    await expect(identifies?.run()).rejects.toThrow('gives processOf');
  });

  describe('what an adapter does wrong', () => {
    const PAGER: BridgeAdapter = {
      harness: 'pager',
      delivery: 'page',
      capabilities: { createSession: false, push: true, steer: false, nativeWindow: true },
      deliver: async () => undefined,
      identify: ({ env }) =>
        env.PAGER ? { harness: 'pager', sessionId: env.PAGER, cwd: '/work/demo' } : undefined,
      health: async () => [
        { id: 'pager', title: 'The pager is on', status: 'ok' },
        { id: 'signal', title: 'The signal is weak', status: 'warn', fix: 'Go outside' },
      ],
    };

    /** Runs one case against the pager with a part of it changed, and counts what it let go. */
    async function run(name: AdapterScenario, wrong: Partial<BridgeAdapter> = {}) {
      let released = 0;
      const target: AdapterConformanceTarget = {
        home,
        cwd: '/work/demo',
        supports: ['identify', 'health'],
        create: () => ({ ...PAGER, ...wrong }),
        received: async () => undefined,
        processOf: (sessionId) => ({ env: { PAGER: sessionId }, cwd: '/work/demo' }),
        release: async () => void (released += 1),
      };
      const found = adapterConformanceCases(target).find((entry) => entry.name === name);
      const failure = await found?.run().then(
        () => undefined,
        (error: Error) => error.message
      );
      return { failure, released };
    }

    it.each(['declares-itself', 'identifies-its-sessions', 'reports-health'] as const)(
      'is nothing when %s holds',
      async (name) => {
        expect(await run(name)).toEqual({ failure: undefined, released: 1 });
      }
    );

    const health = (checks: unknown[]): Partial<BridgeAdapter> => ({
      health: async () => checks as HealthCheck[],
    });
    const caller = { harness: 'pager', sessionId: 'pager-1', cwd: '/work/demo' };

    it.each<[string, AdapterScenario, Partial<BridgeAdapter>, string]>([
      ['a harness name in upper case', 'declares-itself', { harness: 'Pager' }, 'harness name'],
      ['no word for its delivery', 'declares-itself', { delivery: ' ' }, 'how letters travel'],
      [
        'sessions it says it starts and does not',
        'declares-itself',
        { capabilities: { ...PAGER.capabilities, createSession: true } },
        'createSession is there exactly when',
      ],
      [
        'letters it delivers without saying so',
        'declares-itself',
        { capabilities: { ...PAGER.capabilities, push: false } },
        'says it pushes',
      ],
      [
        'a process of no session it takes for one',
        'identifies-its-sessions',
        { identify: () => caller },
        'a process of no session is nobody',
      ],
      [
        'a process it takes for one of another session',
        'identifies-its-sessions',
        { identify: ({ env }) => (env.PAGER ? caller : undefined) },
        'pager-1',
      ],
      [
        'a process it takes for one of another harness',
        'identifies-its-sessions',
        {
          identify: ({ env }) =>
            env.PAGER ? { ...caller, harness: 'codex', sessionId: env.PAGER } : undefined,
        },
        'codex',
      ],
      ['health that says nothing', 'reports-health', health([]), 'health says something'],
      [
        'two health checks of one id',
        'reports-health',
        health([
          { id: 'a', title: 'One', status: 'ok' },
          { id: 'a', title: 'Two', status: 'ok' },
        ]),
        'ids repeat',
      ],
      [
        'a status nobody knows',
        'reports-health',
        health([{ id: 'a', title: 'One', status: 'fine' }]),
        'status of a',
      ],
      [
        'a health check without a title',
        'reports-health',
        health([{ id: 'a', title: ' ', status: 'ok' }]),
        'title of a',
      ],
      [
        'a warning without what to do about it',
        'reports-health',
        health([{ id: 'a', title: 'One', status: 'warn', fix: ' ' }]),
        'a is warn and says what to do',
      ],
    ])('is noticed: %s', async (_what, name, wrong, message) => {
      const { failure, released } = await run(name, wrong);

      expect(failure).toContain(message);
      expect(released).toBe(1);
    });
  });

  it('notices an adapter that lost something its target says it has', async () => {
    const target = {
      ...hostedTarget(),
      supports: ['createSession', 'liveSessions', 'health'] as const,
    };
    const [declares] = adapterConformanceCases(target);

    await expect(declares.run()).rejects.toThrow(
      'the adapter has what the target says it supports, no more and no less'
    );
  });
});
