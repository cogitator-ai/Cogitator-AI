import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bridgePaths, callerFromEnv, type JournalEntry } from '@cogitator-ai/bridge';
import { posix, until, useBridgeRig } from './rig';

describe.skipIf(!posix)('bridge dispatcher', () => {
  const rig = useBridgeRig();

  /** A session of a harness, known to the bridge by the environment its harness gives it */
  function session(variable: 'CLAUDE_CODE_SESSION_ID' | 'CODEX_THREAD_ID', id: string) {
    const caller = callerFromEnv({ [variable]: id }, rig.project);
    if (!caller) throw new Error('The environment named no session');
    return rig.connect(caller);
  }

  it('carries a job between two sessions, and leaves the journal of it readable once stopped', async () => {
    const dispatcher = await rig.serve();
    const claude = await session('CLAUDE_CODE_SESSION_ID', 'claude-session-1');
    const codex = await session('CODEX_THREAD_ID', 'codex-thread-1');
    const label = basename(rig.project);
    expect([claude.agent?.name, codex.agent?.name]).toEqual([`claude@${label}`, `codex@${label}`]);

    const { job } = await claude.createJob({ to: 'codex', body: 'Write the tests' });
    expect(job).toMatchObject({ number: 1, state: 'submitted', to: `codex@${label}` });
    const [task] = await codex.inbox();
    expect(task.text.split('\n')[0]).toContain('not typed by the user');
    const question = await codex.send({ job: 1, kind: 'question', body: 'Mock Redis?' });
    expect(question.job.state).toBe('input-required');
    expect((await claude.inbox()).map((letter) => letter.body)).toEqual(['Mock Redis?']);
    await claude.send({ job: 1, kind: 'answer', body: 'Mock it' });
    expect((await codex.inbox()).map((letter) => letter.body)).toEqual(['Mock it']);
    const status = rig.run(['status', '--json']);
    expect(status.status).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ running: true, agents: 2, activeJobs: 1 });
    await codex.send({ job: 1, kind: 'report', body: 'Done: 14 tests pass' });
    expect(await claude.job(1)).toMatchObject({ state: 'completed', lettersUsed: 4 });
    expect(await claude.inbox()).toMatchObject([{ kind: 'report', outcome: 'completed' }]);

    const second = rig.run(['serve']);
    expect(second.status).toBe(1);
    expect(second.stderr).toContain('already running');
    expect(await dispatcher.stop('SIGTERM')).toBe(0);
    expect(dispatcher.output()).toContain('Bridge dispatcher stopped');
    expect(existsSync(bridgePaths({ home: rig.dir }).socket)).toBe(false);
    expect(rig.run(['status']).status).toBe(1);

    const entries = rig
      .run(['log', '--job', '1', '--json'])
      .stdout.trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JournalEntry);
    expect(entries.filter((e) => e.type === 'job.state').map((e) => e.data?.to)).toEqual([
      'working',
      'input-required',
      'working',
      'completed',
    ]);
  });

  it('survives a crash: the next dispatcher takes over at once and the job goes on', async () => {
    const first = await rig.serve();
    const claude = await session('CLAUDE_CODE_SESSION_ID', 'claude-session-1');
    const codex = await session('CODEX_THREAD_ID', 'codex-thread-1');
    await claude.createJob({ to: 'codex', body: 'Write the tests' });
    await codex.send({ job: 1, kind: 'question', body: 'Mock Redis?' });

    await first.stop('SIGKILL');
    await until(() => claude.closed && codex.closed, 'the clients to notice the crash');
    await expect(claude.job(1)).rejects.toMatchObject({ code: 'not_running' });

    await rig.serve();

    const claudeAgain = await session('CLAUDE_CODE_SESSION_ID', 'claude-session-1');
    const codexAgain = await session('CODEX_THREAD_ID', 'codex-thread-1');
    expect(claudeAgain.agent?.name).toBe(claude.agent?.name);
    expect(await claudeAgain.job(1)).toMatchObject({ state: 'input-required', lettersUsed: 2 });
    expect((await claudeAgain.inbox())[0].body).toBe('Mock Redis?');
    await claudeAgain.send({ job: 1, kind: 'answer', body: 'Yes' });
    await codexAgain.send({ job: 1, kind: 'report', body: 'Done' });
    expect((await claudeAgain.job(1)).state).toBe('completed');
  });
});
