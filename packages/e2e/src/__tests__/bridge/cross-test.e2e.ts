import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { hostBridge, type BridgeAdapter, type SessionRequest } from '@cogitator-ai/bridge';
import { createCrossTestRace, recipeAdapter } from '@cogitator-ai/bridge/recipes';
import { posix, until, useBridgeRig } from './rig.js';

const run = promisify(execFile);
const prices = z.strictObject({ local: z.int(), export: z.int() });
const region = z.enum(['local', 'export']);
const expected = { local: 500, export: 700 };
const original = { local: 1000, export: 1200 };

describe.skipIf(!posix)('cross-test through the public bridge socket', () => {
  const rig = useBridgeRig();

  it('checks the recorded trees after an author edits its worktree again', async () => {
    rig.repository();
    writeFileSync(join(rig.project, 'prices.json'), JSON.stringify(original));
    rig.git('add', 'prices.json');
    rig.git('commit', '-qm', 'The old shipping rates');
    const base = rig.git('rev-parse', 'HEAD');
    const calls: string[] = [];
    const cross = createCrossTestRace({
      instructions: 'Write exactly local or export.',
      testFile: 'region.txt',
      async execute({ repository, tree, author, target, signal }) {
        const read = async (file: string) =>
          (
            await run('git', ['cat-file', 'blob', tree + ':' + file], {
              cwd: repository,
              signal,
              maxBuffer: 1024,
              encoding: 'utf8',
            })
          ).stdout;
        const [test, data] = await Promise.all([read('region.txt'), read('prices.json')]);
        const key = region.parse(test);
        const rates = prices.parse(JSON.parse(data));
        calls.push(`${author}:${key}:${target}:${rates[key]}`);
        return rates[key] === expected[key] ? 'pass' : 'fail';
      },
    });
    const tasks = new Map<string, SessionRequest>();
    const adapter = (harness: string): BridgeAdapter => ({
      harness,
      delivery: 'fixture',
      capabilities: { createSession: true, push: false, steer: false, nativeWindow: false },
      createSession: async (request) => {
        tasks.set(harness, request);
        return { sessionId: harness + '-session', deliveredFirstLetter: true };
      },
    });
    const errors: Error[] = [];
    const host = await hostBridge({
      home: rig.dir,
      tickMs: 100,
      onError: (error) => errors.push(error),
      adapters: [
        adapter('first'),
        adapter('second'),
        adapter('judge'),
        recipeAdapter({ recipes: [cross], pollMs: 20 }),
      ],
    });

    try {
      const caller = await rig.connect({ harness: 'codex', sessionId: 'starter' });
      const { job } = await caller.createJob({
        to: 'recipe',
        body: 'Fix local and export shipping rates.',
        recipe: { name: cross.name, input: { to: ['first', 'second'], judge: 'judge' } },
      });
      const session = async (harness: string) => {
        const task = await until(
          () => tasks.get(harness),
          harness,
          () => errors.join(', ')
        );
        const sessionId = harness + '-session';
        await until(
          async () => (await caller.agents()).find((agent) => agent.sessionId === sessionId),
          sessionId
        );
        const client = await rig.connect({ harness, sessionId });
        return {
          cwd: task.cwd,
          number: task.job.number,
          text: task.firstLetter.text,
          report: (body: string) => client.send({ kind: 'report', job: task.job.number, body }),
        };
      };
      const [a, b] = await Promise.all([session('first'), session('second')]);
      expect(new Set([rig.project, a.cwd, b.cwd]).size).toBe(3);
      expect(a.text).toContain('region.txt');
      expect(b.text).toContain('region.txt');

      writeFileSync(
        join(a.cwd, 'prices.json'),
        JSON.stringify({ ...original, local: expected.local })
      );
      writeFileSync(join(a.cwd, 'region.txt'), 'local');
      await a.report('Fixed local shipping.');
      const recorded = await until(
        async () => (await caller.job(a.number)).changes?.tree,
        'the first Git snapshot'
      );
      expect(rig.git('cat-file', 'blob', recorded + ':region.txt')).toBe('local');
      writeFileSync(join(a.cwd, 'prices.json'), JSON.stringify(original));
      writeFileSync(join(a.cwd, 'region.txt'), 'changed after reporting');

      writeFileSync(join(b.cwd, 'prices.json'), JSON.stringify(expected));
      writeFileSync(join(b.cwd, 'region.txt'), 'export');
      await b.report('Fixed both rates.');
      const judge = await session('judge');
      const matrix = [
        `Test author | base | #${a.number} | #${b.number}`,
        `#${a.number} | fail | pass | pass`,
        `#${b.number} | fail | fail | pass`,
      ].join('\n');
      expect(judge.text).toContain(matrix);
      await judge.report(`Both rates hold.\nTAKE: job ${b.number}`);
      const report = await until(
        async () => (await caller.letters({ job: job.number, kinds: ['report'] }))[0],
        'cross-test report'
      );
      expect(report.body).toContain(matrix);
      expect(report.body).toContain(`would take job #${b.number}`);
      expect(calls.sort()).toEqual(
        [
          `${a.number}:local:base:1000`,
          `${a.number}:local:${a.number}:500`,
          `${a.number}:local:${b.number}:500`,
          `${b.number}:export:base:1200`,
          `${b.number}:export:${a.number}:1200`,
          `${b.number}:export:${b.number}:700`,
        ].sort()
      );
      expect((await caller.job(a.number)).changes?.tree).toBe(recorded);
      expect(readFileSync(join(a.cwd, 'region.txt'), 'utf8')).toBe('changed after reporting');
      expect(readFileSync(join(b.cwd, 'region.txt'), 'utf8')).toBe('export');
      expect(rig.git('rev-parse', 'HEAD')).toBe(base);
      expect(rig.git('status', '--porcelain')).toBe('');
      expect(errors).toEqual([]);
    } finally {
      await host.close();
    }
  });
});
