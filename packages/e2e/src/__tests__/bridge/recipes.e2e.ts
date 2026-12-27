import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentRecord, BridgeJob } from '@cogitator-ai/bridge';
import { posix, until, useBridgeRig } from './rig';

describe.skipIf(!posix)('a recipe of the bridge, on the real command line', () => {
  const rig = useBridgeRig();

  async function handedOver(number: number): Promise<BridgeJob | undefined> {
    const client = await rig.watch();
    return (await client.jobs({})).find((job) => job.number === number);
  }

  const agentOf = (name: string): Promise<AgentRecord> =>
    until(async () => {
      const client = await rig.watch();
      return (await client.agents({ statuses: ['active'] })).find((agent) => agent.name === name);
    }, `${name} to be there`);

  /** The command line as a session the bridge started runs it */
  const as = (agent: AgentRecord) => (args: string[]) =>
    rig.run(args, { CLAUDE_CODE_SESSION_ID: agent.sessionId }, agent.cwd);

  it('has a job done, checked, reviewed, fixed and reviewed again, across a restart of the dispatcher', async () => {
    rig.repository();
    let served = await rig.serve();

    const started = rig.conductor([
      'build',
      'codex',
      '--title',
      'Write the notes',
      '--check',
      'test -f notes.txt',
      '--rounds',
      '1',
      'Write the notes\nrun: echo edited > notes.txt\nsay: Written',
    ]);
    expect(started.status, started.stderr).toBe(0);
    expect(started.stdout).toContain(
      'Job #1 is the build (submitted): codex does the work, then it is checked and reviewed.'
    );
    expect(rig.run(['status']).stdout).toContain('(recipe build)');

    const review = await until(() => handedOver(3), 'the review to be handed over', served.output);
    const worktree = join(rig.project, '.cogitator', 'worktrees', 'job-2-write-the-notes');
    expect(review.cwd).toBe(worktree);
    expect(review.parent).toBe(1);
    const reviewer = await agentOf(review.to);
    expect(reviewer.harness).toBe('claude-code');
    const asked = await rig.fakes.waitForTurn('claude', reviewer.sessionId, () => true);
    expect(asked.input).toContain('Review the work of job #2, done by ');
    expect(asked.input).toContain(`The work is in ${worktree}, a git worktree made from commit `);
    expect(asked.input).toContain('> run: echo edited > notes.txt');
    expect(existsSync(join(worktree, 'notes.txt'))).toBe(true);
    expect(readdirSync(join(rig.dir, 'recipes'))).toHaveLength(1);

    await served.stop('SIGINT');
    served = await rig.serve();

    const found = as(reviewer)([
      'send',
      '--job',
      '3',
      '--kind',
      'report',
      'Read it.\n[major] notes.txt:1 - The notes say nothing',
    ]);
    expect(found.status, found.stderr).toBe(0);

    const again = await until(
      () => handedOver(5),
      'the second review to be handed over',
      () => `${served.output()}\n${rig.run(['log']).stdout.split('\n').slice(-22).join('\n')}`
    );
    const second = await agentOf(again.to);
    expect(second.harness).toBe('claude-code');
    const looked = await rig.fakes.waitForTurn('claude', second.sessionId, () => true);
    expect(looked.input).toContain('This is round 2.');
    expect(looked.input).toContain('[major] notes.txt:1 - The notes say nothing');
    const log = rig.run(['log', '--job', '4']).stdout;
    expect(log).toContain('Fix what the review of your work on job #2 found');
    expect(log).toContain('checks confirmed the result');
    expect(log).not.toContain('no local daemon runs');
    const clean = as(second)(['send', '--job', '5', '--kind', 'report', '[none]']);
    expect(clean.status, clean.stderr).toBe(0);

    const mail = await until(
      () => {
        const read = rig.conductor(['inbox']);
        return read.stdout.includes('passed the review') ? read.stdout : undefined;
      },
      'the report of the recipe',
      served.output
    );
    expect(mail).toContain(
      `passed the review of ${second.name} after 1 round of fixes: nothing at or above major is open.`
    );
    expect(mail).toContain('Checks: passed');
    expect(mail).toContain('Round 1: review in job #3');
    expect(mail).toContain('1 major, fixes in job #4.');
    expect(mail).toContain('take it with accept');
    expect(mail).toContain('[agent bridge] Findings: none.');
    expect(readdirSync(join(rig.dir, 'recipes'))).toEqual([]);

    const taken = rig.conductor(['accept', '2']);
    expect(taken.status, taken.stderr).toBe(0);
    expect(readFileSync(join(rig.project, 'notes.txt'), 'utf8')).toBe('edited\n');
    expect(rig.git('status', '--porcelain')).toBe('A  notes.txt');
    expect(served.output()).not.toContain('!');
  });
});
