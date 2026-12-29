import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { hostBridge, type BridgeAdapter, type SessionRequest } from '@cogitator-ai/bridge';
import { createCrossTestRace, recipeAdapter } from '@cogitator-ai/bridge/recipes';
import { header } from '../_shared/setup.js';

const git = promisify(execFile);
const rates = z.strictObject({ local: z.int(), export: z.int() });
const region = z.enum(['local', 'export']);

/** Each author chooses a regression case. The host owns the expected rates, in cents. */
const cross = createCrossTestRace({
  instructions: 'Write exactly local or export.',
  testFile: 'region.txt',
  async execute({ repository, tree, signal }) {
    const read = async (file: string) => {
      const { stdout } = await git('git', ['cat-file', 'blob', tree + ':' + file], {
        cwd: repository,
        signal,
        maxBuffer: 1024,
        encoding: 'utf8',
      });
      return stdout;
    };
    const [test, table] = await Promise.all([read('region.txt'), read('prices.json')]);
    const key = region.parse(test.trim());
    const prices = rates.parse(JSON.parse(table));
    const expected = { local: 500, export: 700 };
    return prices[key] === expected[key] ? 'pass' : 'fail';
  },
});

async function waitFor<T>(read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(25);
  }
  throw new Error('Timed out waiting for the bridge');
}

/** Two scripted sessions work in independent worktrees. Only Git reads their submitted files. */
async function run(home: string, project: string) {
  const tasks = new Map<string, SessionRequest>();
  const worker = (harness: string): BridgeAdapter => ({
    harness,
    delivery: 'example',
    capabilities: { createSession: true, push: false, steer: false, nativeWindow: false },
    createSession: async (request) => {
      tasks.set(harness, request);
      return { sessionId: harness + '-session', deliveredFirstLetter: true };
    },
  });
  const host = await hostBridge({
    home,
    tickMs: 100,
    adapters: [worker('first'), worker('second'), recipeAdapter({ recipes: [cross], pollMs: 50 })],
  });
  const bridge = host.dispatcher;
  try {
    const caller = await bridge.register({
      harness: 'codex',
      sessionId: 'starter',
      cwd: project,
      project,
    });
    const { job } = await bridge.createJob(caller.name, {
      to: 'recipe',
      body: 'Update prices.json to 500 cents locally and 700 for export. Put the region you test in region.txt.',
      recipe: { name: cross.name, input: { to: ['first', 'second'] } },
    });

    for (const [name, prices, test] of [
      ['first', { local: 500, export: 1200 }, 'local'],
      ['second', { local: 500, export: 700 }, 'export'],
    ] as const) {
      const task = await waitFor(async () => tasks.get(name));
      writeFileSync(join(task.cwd, 'prices.json'), JSON.stringify(prices));
      writeFileSync(join(task.cwd, 'region.txt'), test);
      console.log(`Job #${task.job.number} checks the ${test} rate.`);
      await bridge.send(task.agentName, { job: task.job.number, kind: 'report', body: 'Ready.' });
    }

    const report = await waitFor(
      async () => (await bridge.letters({ job: job.number, kinds: ['report'] }))[0]
    );
    console.log('\n' + report.body);
  } finally {
    await host.close();
  }
}

async function main() {
  header('Agent bridge: cross-test shipping rates');
  const base = process.platform !== 'win32' && existsSync('/tmp') ? '/tmp' : tmpdir();
  const root = realpathSync(mkdtempSync(join(base, 'cross-test-')));
  try {
    const project = join(root, 'store');
    mkdirSync(project);
    const setup = (...args: string[]) => execFileSync('git', args, { cwd: project });
    setup('init', '-q', '-b', 'main');
    writeFileSync(join(project, '.gitignore'), '.cogitator\n');
    writeFileSync(join(project, 'prices.json'), JSON.stringify({ local: 1000, export: 1200 }));
    setup('add', '-A');
    setup(
      '-c',
      'user.name=Example',
      '-c',
      'user.email=example@example.com',
      'commit',
      '-qm',
      'Old rates'
    );
    await run(join(root, 'bridge'), project);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
