import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PermissionHookCall } from '../adapter';
import { claudeCodeAdapter } from '../adapters/claude';
import { BridgeClient } from '../client';
import { hostBridge, type BridgeHost } from '../host';
import { bridgePaths } from '../paths';
import { answerPermissionHook, askLeave, describeAsk } from '../permit';
import type { CallerIdentity, Rights } from '../types';
import { socketDir } from './helpers';

const identity = (harness: string, sessionId: string): CallerIdentity => ({
  harness,
  sessionId,
  cwd: '/work/demo',
  project: '/work/demo',
});

const PUSH: PermissionHookCall = {
  caller: identity('codex', 'thread-codex'),
  ask: { tool: 'Bash', access: 'command', command: 'git push', cwd: '/work/demo' },
  body: 'Push the branch',
  answer: (verdict, reason) => `${verdict}: ${reason}`,
};

let home: string;
let removeHome: () => void;
let host: BridgeHost | undefined;
const clients: BridgeClient[] = [];

const socketPath = (): string => bridgePaths({ home }).socket;

async function connect(caller: CallerIdentity): Promise<BridgeClient> {
  const client = await BridgeClient.connect({ socketPath: socketPath(), caller });
  clients.push(client);
  return client;
}

/** A bridge where Claude handed Codex the named jobs, and may allow what `rights` says. */
async function handed(rights: Rights, ...jobs: string[]): Promise<BridgeClient> {
  host = await hostBridge({ home, rights: () => rights });
  const claude = await connect(identity('claude-code', 'session-claude'));
  await connect(PUSH.caller);
  for (const body of jobs) await claude.createJob({ to: 'codex', body });
  return claude;
}

const ask = (options: Partial<Parameters<typeof askLeave>[0]> = {}) =>
  askLeave({ socketPath: socketPath(), call: PUSH, timeoutMs: 5_000, ...options });

const requested = (claude: BridgeClient) =>
  vi.waitFor(async () => {
    const [letter] = await claude.letters({ job: 1, kinds: ['permission'] });
    expect(letter).toBeDefined();
    return letter;
  });

beforeEach(() => {
  ({ dir: home, remove: removeHome } = socketDir());
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await host?.close();
  host = undefined;
  removeHome();
});

describe('a hook that asks leave for a call through the bridge', () => {
  it('hears the decision of the one who handed the job over, in the words of its harness', async () => {
    const claude = await handed('allow', 'Ship the fix');

    const allowed = answerPermissionHook({
      socketPath: socketPath(),
      call: PUSH,
      timeoutMs: 5_000,
    });
    expect(await requested(claude)).toMatchObject({ body: 'Push the branch', ask: PUSH.ask });
    await claude.send({ job: 1, kind: 'answer', body: 'Go ahead', verdict: 'allow' });
    expect(await allowed).toBe('allow: Go ahead');

    const refused = ask({ call: { ...PUSH, ask: { ...PUSH.ask, command: 'git push -f' } } });
    await vi.waitFor(async () => expect((await claude.job(1)).state).toBe('input-required'));
    await claude.send({ job: 1, kind: 'answer', body: 'Never force', verdict: 'deny' });
    expect(await refused).toEqual({
      state: 'decided',
      verdict: 'deny',
      reason: 'Refused by claude@demo: Never force',
    });
  });

  it('takes a request the bridge would not pass on for a refusal', async () => {
    await handed('allow', 'Ship the fix');

    expect(await ask({ call: { ...PUSH, body: 'x'.repeat(1_000_000) } })).toMatchObject({
      state: 'decided',
      verdict: 'deny',
    });
  });

  it('leaves the call to the harness when nobody decided in time, and takes the request back', async () => {
    const claude = await handed('allow', 'Ship the fix');

    expect(await ask({ timeoutMs: 20 })).toEqual({ state: 'open', why: 'nobody decided in time' });

    expect((await claude.job(1)).state).toBe('working');
    await expect(
      claude.send({ job: 1, kind: 'answer', body: 'Go', verdict: 'allow' })
    ).rejects.toThrow();
  });

  it('leaves the call to the harness when it is not told whose job the call is for', async () => {
    expect(await ask()).toEqual({ state: 'open', why: 'no bridge dispatcher runs' });

    const claude = await handed('allow');
    expect(await ask()).toEqual({ state: 'open', why: 'the session carries out no job' });
    expect(
      await answerPermissionHook({ socketPath: socketPath(), call: PUSH, timeoutMs: 5_000 })
    ).toBeUndefined();

    await claude.createJob({ to: 'codex', body: 'Ship the fix' });
    await claude.createJob({ to: 'codex', body: 'Write the notes' });
    expect(await ask()).toEqual({ state: 'open', why: 'the session carries out several jobs' });
    expect(await claude.letters({ kinds: ['permission'] })).toEqual([]);
  });
});

describe('the words of a letter that asks leave', () => {
  it.each([
    [{ tool: 'Bash', access: 'command', command: 'ls' }, undefined, 'Run in its folder:\nls'],
    [
      { tool: 'Bash', access: 'command', command: 'ls', cwd: '/w', env: { A: '1', B: '2' } },
      ' List it ',
      'List it\nRun in /w with A=1, B=2:\nls',
    ],
    [{ tool: 'Web', access: 'fetch', url: 'https://a.example' }, '', 'Fetch https://a.example'],
    [{ tool: 'Edit', access: 'edit', paths: ['/a', '/b'] }, undefined, 'Change: /a, /b'],
    [{ tool: 'Read', access: 'read', paths: ['/a'] }, 'Read: /a', 'Read: /a'],
    [{ tool: 'Deploy', access: 'other' }, undefined, 'Call Deploy'],
    [{ tool: 'Edit', access: 'edit', paths: [] }, undefined, 'Call Edit'],
  ] as const)('show the call %j whole', (asked, said, words) => {
    expect(describeAsk(asked as unknown as PermissionHookCall['ask'], said)).toBe(words);
  });
});

describe('what Claude Code writes to its hooks when a call needs leave', () => {
  const claude = claudeCodeAdapter({ env: {} });
  const read = (hookInput: string) =>
    claude.permissionHook?.({ env: {}, cwd: '/elsewhere', hookInput });
  const call = (tool: string, input?: Record<string, unknown>, more: object = {}) =>
    read(
      JSON.stringify({
        session_id: 'session-1',
        cwd: '/work/demo',
        hook_event_name: 'PermissionRequest',
        tool_name: tool,
        ...(input && { tool_input: input }),
        ...more,
      })
    );

  it('names the session that makes the call, and the mode it runs in', () => {
    expect(call('Bash', { command: 'ls' }, { permission_mode: 'plan' })?.caller).toEqual({
      harness: 'claude-code',
      sessionId: 'session-1',
      cwd: '/work/demo',
      project: '/work/demo',
      permissionMode: 'plan',
    });
  });

  it.each([
    [
      'Bash',
      { command: 'git push', description: 'Push it' },
      { tool: 'Bash', access: 'command', command: 'git push', cwd: '/work/demo' },
      'Push it\nRun in /work/demo:\ngit push',
    ],
    [
      'Edit',
      { file_path: 'src/a.ts' },
      { tool: 'Edit', access: 'edit', paths: ['/work/demo/src/a.ts'] },
      'Change: /work/demo/src/a.ts',
    ],
    [
      'NotebookEdit',
      { notebook_path: '../b.ipynb' },
      { tool: 'NotebookEdit', access: 'edit', paths: ['/work/b.ipynb'] },
      'Change: /work/b.ipynb',
    ],
    [
      'Read',
      { file_path: '/etc/hosts' },
      { tool: 'Read', access: 'read', paths: ['/etc/hosts'] },
      'Read: /etc/hosts',
    ],
    [
      'Grep',
      { pattern: 'key' },
      { tool: 'Grep', access: 'read', paths: ['/work/demo'] },
      'Read: /work/demo',
    ],
    [
      'WebFetch',
      { url: 'https://a.example' },
      { tool: 'WebFetch', access: 'fetch', url: 'https://a.example' },
      'Fetch https://a.example',
    ],
    [
      'mcp__shop__buy',
      { item: 7, description: 'Buy it' },
      { tool: 'mcp__shop__buy', access: 'other' },
      'Buy it\nCall mcp__shop__buy with {"item":7,"description":"Buy it"}',
    ],
    ['Bash', { command: ' ' }, { tool: 'Bash', access: 'other' }, 'Call Bash with {"command":" "}'],
    ['Edit', {}, { tool: 'Edit', access: 'other' }, 'Call Edit with {}'],
    ['WebFetch', { url: 7 }, { tool: 'WebFetch', access: 'other' }, 'Call WebFetch with {"url":7}'],
  ])('says what a call of %s with %j touches', (tool, input, asked, words) => {
    expect(call(tool, input)).toMatchObject({ body: words });
    expect(call(tool, input)?.ask).toEqual(asked);
  });

  it('is answered with the decision, and with why when it is a refusal', () => {
    const asked = call('Bash', { command: 'ls' });
    const decided = (behavior: object) => ({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: behavior },
    });

    expect(JSON.parse(asked?.answer('allow', 'Fine') ?? '')).toEqual(
      decided({ behavior: 'allow' })
    );
    expect(JSON.parse(asked?.answer('deny', 'Not now') ?? '')).toEqual(
      decided({ behavior: 'deny', message: 'Not now' })
    );
  });

  it('tells of an open dialog of a session, and of no other notification', () => {
    const stuck = (more: object) =>
      claude.stuckHook?.({
        env: {},
        cwd: '/elsewhere',
        hookInput: JSON.stringify({
          session_id: 'session-1',
          cwd: '/work/demo',
          hook_event_name: 'Notification',
          notification_type: 'permission_prompt',
          ...more,
        }),
      });

    expect(stuck({ message: ' Claude needs your permission to use Bash ' })).toEqual({
      caller: {
        harness: 'claude-code',
        sessionId: 'session-1',
        cwd: '/work/demo',
        project: '/work/demo',
      },
      what: 'Claude needs your permission to use Bash',
    });
    expect(stuck({})?.what).toBe('Claude Code needs a permission');
    expect(stuck({ notification_type: 'idle_prompt' })).toBeUndefined();
    expect(stuck({ hook_event_name: 'Stop' })).toBeUndefined();
  });

  it('is nothing to ask about when the input is not that of the hook', () => {
    expect(read('not json')).toBeUndefined();
    expect(call('Bash', { command: 'ls' }, { hook_event_name: 'PreToolUse' })).toBeUndefined();
    expect(call('', { command: 'ls' })).toBeUndefined();
    expect(claude.permissionHook?.({ env: {}, cwd: '/elsewhere' })).toBeUndefined();
    expect(claude.stuckHook?.({ env: {}, cwd: '/elsewhere' })).toBeUndefined();
    expect(claude.stuckHook?.({ env: {}, cwd: '/elsewhere', hookInput: '{' })).toBeUndefined();
  });
});
