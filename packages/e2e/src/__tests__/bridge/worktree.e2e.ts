import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { posix, until, useBridgeRig } from './rig';

describe.skipIf(!posix)('a job in a worktree of its own, on the real command line', () => {
  const rig = useBridgeRig();

  it('is done apart, checked by the bridge, and its work is taken into the checkout', async () => {
    rig.repository();
    const served = await rig.serve();

    const handed = rig.conductor([
      'delegate',
      'claude',
      '--worktree',
      '--title',
      'Write the notes',
      '--check',
      'test -f notes.txt',
      '--check',
      'touch ran-unasked',
      'Write the notes\nrun: pwd\nedit: notes.txt\ntool: bridge.report {"job":1,"result":"Written"}',
    ]);
    expect(handed.status, handed.stderr).toBe(0);
    expect(handed.stdout).toContain('It is done in a git worktree of its own');
    const worktree = join(rig.project, '.cogitator', 'worktrees', 'job-1-write-the-notes');

    const mail = await until(
      () => {
        const read = rig.conductor(['inbox']);
        return read.stdout.includes('Written') ? read.stdout : undefined;
      },
      'the report to come with its checks',
      served.output
    );
    expect(mail).toContain(
      `[agent bridge] Changed in the worktree of the job, ${worktree}: 1 file, +1 -0: notes.txt.`
    );
    expect(mail).toContain('[agent bridge] Checks. Not verified: 1 of 2 checks passed.');
    expect(mail).toMatch(/- not run: touch ran-unasked: the rules of \S+ do not allow the command/);
    expect(existsSync(join(worktree, 'ran-unasked'))).toBe(false);
    expect(existsSync(join(rig.project, 'notes.txt'))).toBe(false);
    expect(existsSync(join(rig.project, '.claude', 'worktrees'))).toBe(false);
    const [started] = await rig.fakes.claudeSessions({ all: true });
    const turn = await rig.fakes.waitForTurn('claude', started.sessionId, () => true);
    expect(turn.ran[0]).toMatchObject({ command: 'pwd', stdout: `${worktree}\n` });

    const taken = rig.conductor(['accept', '1']);
    expect(taken.status, taken.stderr).toBe(0);
    expect(taken.stdout).toContain(
      `The work of job #1 is in ${rig.project}: 1 file, +1 -0, staged and not committed`
    );
    expect(readFileSync(join(rig.project, 'notes.txt'), 'utf8')).toBe('edited\n');
    expect(rig.git('status', '--porcelain')).toBe('A  notes.txt');
    expect(existsSync(worktree)).toBe(false);
    expect(rig.git('branch', '--list', 'cogitator/*')).toBe('');

    const log = rig.run(['log', '--job', '1']).stdout;
    expect(log).toContain(`works in a worktree of its own: ${worktree}`);
    expect(log).toContain(`work taken into ${rig.project}`);
  });
});
