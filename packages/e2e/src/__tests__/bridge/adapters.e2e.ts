import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HealthCheck } from '@cogitator-ai/bridge';
import { BRIDGE_NOTES_START } from '@cogitator-ai/bridge/tools';
import { callTool, CLI, posix, until, useBridgeRig } from './rig';

/** How a session of a stand-in harness runs the command line of the bridge */
const BRIDGE = `"${process.execPath}" "${CLI}" bridge`;

describe.skipIf(!posix)('bridge adapters', () => {
  const rig = useBridgeRig();

  /** A script in the project a stand-in session runs with `run: sh ./<name>` */
  function writeScript(name: string, body: string): void {
    const path = join(rig.project, name);
    writeFileSync(path, `#!/bin/sh\nset -e\n${body}\n`);
    chmodSync(path, 0o755);
  }

  it('carries a job from a Claude Code window to a Codex thread it starts, a question and the report back', async () => {
    expect(rig.run(['install', '--yes']).status).toBe(0);
    const report = callTool('report', { job: 1, result: 'Done: 14 tests pass' });
    const answer = callTool('answer', { job: 1, answer: `Mock it\n${report}` });
    const ask = callTool('ask', { job: 1, question: `Mock Redis or run a real one?\n${answer}` });
    const delegate = callTool('delegate', {
      to: 'codex',
      task: `Write the tests for the rate limiter\n${ask}`,
    });
    await rig.serve();
    await rig.fakes.startCodexDaemon();
    const claude = await rig.fakes.openClaudeWindow({ cwd: rig.project, env: rig.env() });

    await rig.fakes.say(claude, delegate);

    const client = await rig.watch();
    const done = await until(
      async () => {
        const [job] = await client.jobs({});
        return job?.state === 'completed' ? job : undefined;
      },
      'the job to be reported on',
      () => JSON.stringify(rig.fakes.transcript('claude', claude))
    );
    expect(done).toMatchObject({ number: 1, lettersUsed: 4 });
    const [orchestrator] = await client.agents({ harness: 'claude-code' });
    const [worker] = await client.agents({ harness: 'codex' });
    expect(orchestrator).toMatchObject({ sessionId: claude, delivery: 'hook', name: done.from });
    expect(worker).toMatchObject({ delivery: 'queue', name: done.to, status: 'active' });

    const reported = await rig.fakes.waitForTurn('claude', claude, (turn) =>
      turn.input.split('\n')[0].includes('| report from codex@')
    );
    expect(reported.input.split('\n')[1]).toBe('Done: 14 tests pass');
    expect(reported.wokenBy).toBe('hook');
    expect(reported.input).toContain('Reply with the bridge tools');
    const claudeTurns = rig.fakes.transcript('claude', claude);
    expect(claudeTurns.map((turn) => turn.wokenBy)).toEqual(['user', 'hook', 'hook']);
    expect(claudeTurns[0].tools[0]).toMatchObject({ tool: 'bridge.delegate', isError: false });
    expect(claudeTurns[0].tools[0].sent).toMatchObject({
      _bridge: { harness: 'claude-code', session: claude },
    });
    expect(claudeTurns[1].tools[0]).toMatchObject({ tool: 'bridge.answer', isError: false });
    expect(claudeTurns[1].input.split('\n').slice(0, 2)).toEqual([
      expect.stringMatching(
        /^\[agent bridge\] job #1 .* \| question from codex@.* \| not typed by the user$/
      ),
      'Mock Redis or run a real one?',
    ]);
    const codexTurns = await until(() => {
      const turns = rig.fakes.transcript('codex', worker.sessionId);
      return turns.length >= 2 ? turns : undefined;
    }, 'the thread to end the turn it reported in');
    expect(codexTurns.map((turn) => turn.wokenBy)).toEqual(['exec', 'queue']);
    expect(codexTurns[0].input).toContain('Write the tests for the rate limiter');
    expect(codexTurns[1].input.split('\n')[1]).toBe('Mock it');
    expect(codexTurns.map((turn) => turn.tools.map((run) => [run.tool, run.isError]))).toEqual([
      [['bridge.ask', false]],
      [['bridge.report', false]],
    ]);
    const reports = await client.letters({ job: 1, kinds: ['report'] });
    expect(reports.map((letter) => letter.body)).toEqual(['Done: 14 tests pass']);

    const delivered = (await client.readJournal({ job: 1 })).filter(
      (entry) => entry.type === 'letter.delivered'
    );
    expect(delivered.map((entry) => [entry.agent, entry.data?.via ?? 'adapter'])).toEqual([
      [worker.name, 'adapter'],
      [orchestrator.name, 'wait'],
      [worker.name, 'adapter'],
      [orchestrator.name, 'wait'],
    ]);
    await until(async () => {
      const status = await client.status();
      return status.waiting.includes(orchestrator.name);
    }, 'the window to wait for mail again');
  });

  it('starts a Claude Code session for a job from Codex, and Codex wakes with its report', async () => {
    rig.fakes.trustFolder(rig.project);
    writeScript(
      'delegate.sh',
      `printf 'Review the diff\\nrun: sh ./report.sh\\n' | ${BRIDGE} delegate claude -`
    );
    writeScript('report.sh', `${BRIDGE} send --job 1 --kind report "Two problems found"`);
    await rig.serve();
    await rig.fakes.startCodexApp();
    const thread = await rig.fakes.openCodexThread({ cwd: rig.project });

    await rig.fakes.run(
      'codex',
      ['queue', '--thread', thread, '--message', 'run: sh ./delegate.sh', '--resume'],
      {
        env: rig.env(),
      }
    );

    const report = await rig.fakes.waitForTurn('codex', thread, (turn) =>
      turn.input.includes('Two problems found')
    );
    expect(report.input.split('\n')[0]).toMatch(
      /\| report from claude@.* \| not typed by the user$/
    );
    const client = await rig.watch();
    expect(await client.job(1)).toMatchObject({ state: 'completed' });
    const [started] = await rig.fakes.claudeSessions();
    expect(started).toMatchObject({ kind: 'background', cwd: rig.project });
    const [reviewer] = await client.agents({ harness: 'claude-code' });
    expect(reviewer).toMatchObject({ sessionId: started.sessionId, status: 'active' });
    const registered = (await client.readJournal({})).filter(
      (entry) => entry.type === 'agent.registered' && entry.agent === reviewer.name
    );
    expect(registered).toHaveLength(1);
    expect(
      await client.agents({ harness: 'claude-code', statuses: ['active', 'starting', 'gone'] })
    ).toHaveLength(1);

    await until(
      async () => (await client.status()).waiting.includes(reviewer.name),
      'its hook to wait'
    );
  });

  it('wakes a waiting session with the mail on stderr and exit code 2, which a typo never gives', async () => {
    await rig.serve();
    const codex = { CODEX_THREAD_ID: 'thread-waits' };
    const claude = { CLAUDE_CODE_SESSION_ID: 'claude-sends' };
    expect(rig.run(['inbox'], codex).status).toBe(0);
    const waiting = rig.spawn(['wait', '--timeout', '30'], rig.env(codex));
    let stdout = '';
    let stderr = '';
    waiting.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    waiting.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => waiting.once('exit', resolve));
    const client = await rig.watch();
    await until(async () => (await client.status()).waiting.length === 1, 'the waiter to arm');

    expect(rig.run(['delegate', 'codex', 'Write the tests'], claude).status).toBe(0);

    expect(await exited).toBe(2);
    expect(stdout).toBe('');
    expect(stderr.split('\n').slice(0, 2)).toEqual([
      expect.stringMatching(/^\[agent bridge\] job #1 .* \| not typed by the user$/),
      'Write the tests',
    ]);
    expect(stderr).toContain('bridge send --job <number> --kind');
    await until(
      async () => (await client.letters({ job: 1 }))[0].state === 'delivered',
      'the letter to be confirmed'
    );

    const typo = rig.run(['wait', '--bogus'], codex);
    expect(typo.status).toBe(1);
    expect(typo.stderr).toContain("unknown option '--bogus'");
  });
});

describe.skipIf(!posix)('a bridge set up on a machine', () => {
  const rig = useBridgeRig();

  it('in a folder of its own is the one its sessions call, though nothing in their environment names it', async () => {
    rig.fakes.trustFolder(rig.project);
    const own = join(rig.dir, 'own');
    const served = await rig.serve(
      ['--home', own],
      rig.fakes.env({ ...process.env, FAKE_CLAUDE_BG_CLEAN_ENV: '1' })
    );
    const client = await rig.connect({ harness: 'conductor', sessionId: 'c1' }, own);
    await client.createJob({ to: 'claude', body: 'Review the diff' });
    const agent = await until(
      async () => (await client.agents({ harness: 'claude-code', statuses: ['active'] }))[0],
      'the session to start',
      served.output
    );
    await until(
      async () => (await client.status()).waiting.includes(agent.name),
      'the hook of the session to find the dispatcher by --home',
      served.output
    );

    await client.send({ job: 1, kind: 'note', body: `Skip generated files\n${callTool('jobs')}` });

    const woken = await rig.fakes.waitForTurn('claude', agent.sessionId, (turn) =>
      turn.input.includes('Skip generated files')
    );
    expect(woken.wokenBy).toBe('hook');
    expect(woken.tools[0].isError, woken.tools[0].text).toBe(false);
    expect(woken.tools[0].text).toContain('#1 working');
  });

  it('finds both harnesses set up after install, and nothing of it left after uninstall', async () => {
    await rig.serve();
    const doctor = () => {
      const { status, stdout } = rig.run(['doctor', '--json']);
      const { sections } = JSON.parse(stdout) as {
        sections: { harness: string; checks: HealthCheck[] }[];
      };
      const checks = sections.flatMap(({ harness, checks: made }) =>
        made.map((check) => [`${harness} ${check.id}`, check.status] as const)
      );
      return { status, checks: Object.fromEntries(checks) };
    };
    const file = (...path: string[]) => join(rig.project, ...path);

    const installed = rig.run(['install', '--yes', '--take-jobs']);
    expect(installed.status, installed.stderr).toBe(0);
    expect(readFileSync(file('CLAUDE.md'), 'utf8')).toContain(BRIDGE_NOTES_START);
    expect(readFileSync(file('AGENTS.md'), 'utf8')).toContain('without asking the user first');
    const ready = doctor();
    expect(ready.status).toBe(0);
    expect(ready.checks).toMatchObject({
      'bridge dispatcher': 'ok',
      'claude-code version': 'ok',
      'claude-code hook': 'ok',
      'claude-code tools': 'ok',
      'claude-code caller': 'ok',
      'codex version': 'ok',
      'codex tools': 'ok',
    });

    expect(rig.run(['uninstall', '--yes']).status).toBe(0);
    expect(rig.run(['uninstall', 'codex', '--user', '--yes']).status).toBe(0);
    for (const path of [
      file('.claude', 'settings.local.json'),
      file('CLAUDE.md'),
      file('AGENTS.md'),
    ]) {
      expect(existsSync(path), path).toBe(false);
    }
    expect(doctor().checks).toMatchObject({
      'claude-code hook': 'warn',
      'claude-code tools': 'warn',
      'codex tools': 'warn',
    });
  });
});
