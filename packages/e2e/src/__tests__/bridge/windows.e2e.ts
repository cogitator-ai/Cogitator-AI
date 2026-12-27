import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { posix, until, useBridgeRig } from './rig';

describe.skipIf(!posix)('a Claude Code session the bridge starts', () => {
  const rig = useBridgeRig();

  it('asks leave through the bridge, and goes on once the person allows the call', async () => {
    rig.fakes.trustFolder(rig.project);
    const served = await rig.serve();
    const client = await rig.connect({ harness: 'conductor', sessionId: 'conductor-1' });

    await client.createJob({
      to: 'claude',
      body: 'Ship the fix\nedit: notes.txt\nbash: echo pushed\nsay: Shipped',
    });
    const asks = await until(
      () => {
        const listed = rig.run(['asks']);
        return listed.stdout.includes('asks leave') ? listed.stdout : undefined;
      },
      'the request to reach the person',
      served.output
    );

    expect(asks).toContain('Job #1 "Ship the fix"');
    expect(asks).toContain(`Run in ${rig.project}:`);
    expect(asks).toContain('echo pushed');
    expect(asks).toContain('Allow: cogitator bridge allow 1');
    expect(readFileSync(join(rig.project, 'notes.txt'), 'utf8')).toBe('edited\n');
    const [session] = await rig.fakes.claudeSessions();
    expect(session).toMatchObject({ state: 'blocked', waitingFor: 'permission prompt' });

    const allowed = rig.run(['allow', '1', 'The', 'branch', 'is', 'reviewed']);

    expect(allowed).toMatchObject({ status: 0 });
    expect(allowed.stdout).toMatch(/^Allowed: claude@\S+ is told\. Job #1 is working/);
    const turn = await rig.fakes.waitForTurn('claude', session.sessionId, () => true);
    expect(turn.ran.map((run) => [run.command, run.code, run.stdout])).toEqual([
      ['edit notes.txt', 0, ''],
      ['echo pushed', 0, 'pushed\n'],
    ]);
    expect(rig.run(['asks']).stdout).toContain('Nothing waits for you');
    expect((await rig.fakes.claudeSessions())[0]).not.toHaveProperty('waitingFor');
    await until(
      () => readFileSync(join(rig.dir, 'inbox.json'), 'utf8').includes('"archived"'),
      'the item of the request to be put away'
    );
  });
});
