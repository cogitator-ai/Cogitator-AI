import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestError, type AgentContext } from '@agentclientprotocol/sdk';
import {
  SessionHost,
  type AppServerNotification,
  type TurnInfo,
  type TurnStartOptions,
} from '@cogitator-ai/app-server';
import { Cogitator, LocalWorkspace } from '@cogitator-ai/core';
import type { StreamEvent } from '@cogitator-ai/server-shared';
import { AcpAgentProvider, type AcpAgentProviderOptions } from '../client/provider';
import { SILENT_AGENT_ARGS, fakeAcpAgent } from './fake-agent';
import { waitUntil } from './helpers';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

let dir: string;
let workspace: LocalWorkspace;

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'acp-provider-')));
  workspace = new LocalWorkspace({ root: dir });
  await workspace.start();
});

afterEach(async () => {
  await workspace.dispose();
  rmSync(dir, { recursive: true, force: true });
});

function setup(
  options: Partial<AcpAgentProviderOptions> = {},
  agentOptions: Parameters<typeof fakeAcpAgent>[0] = {}
) {
  const fake = fakeAcpAgent(agentOptions);
  const provider = new AcpAgentProvider({
    agent: { app: fake.app },
    workspace,
    name: 'fake',
    description: 'A fake ACP agent',
    authMethodId: 'fake',
    ...options,
  });
  const host = new SessionHost({
    cogitator: new Cogitator({ memory: { adapter: 'memory' } }),
    agents: {},
    providers: { fake: provider },
    exposeErrors: true,
  });
  const notifications: AppServerNotification[] = [];
  host.subscribe((notification) => notifications.push(notification));
  const events = (turnId: string): StreamEvent[] =>
    notifications.flatMap((n) =>
      n.method === 'turn/event' && n.params.turnId === turnId ? [n.params.event] : []
    );
  const completed = async (turnId: string): Promise<TurnInfo> => {
    let found: TurnInfo | undefined;
    await waitUntil(() => {
      for (const n of notifications) {
        if (n.method === 'turn/completed' && n.params.turn.id === turnId) found = n.params.turn;
      }
      return found !== undefined;
    });
    return found!;
  };
  const run = async (threadId: string, text: string, turnOptions: TurnStartOptions = {}) => {
    const turn = await host.startTurn({ threadId, input: [{ type: 'text', text }] }, turnOptions);
    return { done: await completed(turn.id), events: events(turn.id) };
  };
  return { fake, provider, host, notifications, run, completed };
}

describe('AcpAgentProvider', () => {
  it('lists the external agent and streams its turn as stream events kept in the thread', async () => {
    const { host, fake, provider, run } = setup();
    expect(host.agents()).toEqual([
      { name: 'fake', description: 'A fake ACP agent', default: true, external: true },
    ]);
    const thread = await host.startThread({});
    const { done, events } = await run(thread.id, 'speak hello there; plan Fix the bug');
    expect(done).toMatchObject({ status: 'completed', output: 'hello there' });
    const types = events.map((event) => event.type);
    expect(types[0]).toBe('start');
    expect(types.at(-1)).toBe('finish');
    expect(types).toEqual(
      expect.arrayContaining(['reasoning-delta', 'text-delta', 'tool-call-start', 'tool-result'])
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool-call-start', toolName: 'write_todos' })
    );
    const resumed = await host.resumeThread(thread.id);
    expect(resumed.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'speak hello there; plan Fix the bug'],
      ['assistant', 'hello there'],
    ]);
    expect(resumed.thread.metadata['acp.agentSessionId']).toBe('fake_1');

    await run(thread.id, 'speak again');
    expect(fake.log.sessions).toEqual(['fake_1']);
    expect(fake.log.prompts.map((p) => p.sessionId)).toEqual(['fake_1', 'fake_1']);
    await provider.close();
    await host.close();
  });

  it('decides permission requests with the rules, and asks the client otherwise', async () => {
    const { fake, provider, host, run } = setup({
      permissions: { rules: { allow: ['Bash(echo ok)'] } },
    });
    const thread = await host.startThread({});
    const allowed = await run(thread.id, 'command echo ok');
    expect(allowed.done.status).toBe('completed');
    expect(fake.log.permissions.at(-1)?.outcome).toBe('yes');
    expect(allowed.events).toContainEqual(
      expect.objectContaining({
        type: 'tool-result',
        result: { output: 'ok', exitCode: 0 },
      })
    );

    const onApproval = vi.fn(async () => ({ approved: false as const }));
    await run(thread.id, 'command echo other', { onApproval });
    expect(onApproval).toHaveBeenCalledTimes(1);
    expect(onApproval.mock.calls[0]).toMatchObject([
      { request: { toolName: 'run_command', arguments: { command: 'echo other' } } },
    ]);
    expect(fake.log.permissions.at(-1)?.outcome).toBe('no');

    await run(thread.id, 'command echo third');
    expect(fake.log.permissions.at(-1)?.outcome).toBe('no');
    await provider.close();
    await host.close();
  });

  it('keeps an always answer as a rule of the thread', async () => {
    const { fake, provider, host, run } = setup();
    const thread = await host.startThread({});
    const onApproval = vi.fn(async () => ({ approved: true as const, remember: true }));
    await run(thread.id, 'command echo hi', { onApproval });
    await run(thread.id, 'command echo hi', { onApproval });
    expect(onApproval).toHaveBeenCalledTimes(1);
    expect(fake.log.permissions.map((p) => p.outcome)).toEqual(['yes', 'yes']);
    await provider.close();
    await host.close();
  });

  it('serves files from the workspace with the permission checks of the mode', async () => {
    writeFileSync(join(dir, 'notes.txt'), 'first line\nsecond line\n');
    const { fake, provider, host, run } = setup();
    const thread = await host.startThread({ permissionMode: 'acceptEdits' });
    const { done } = await run(
      thread.id,
      `read ${join(dir, 'notes.txt')}; write ${join(dir, 'out.txt')}`
    );
    expect(done.output).toBe(' read:first line wrote');
    expect(readFileSync(join(dir, 'out.txt'), 'utf8')).toBe('written by agent\n');

    await host.setPermissionMode(thread.id, 'plan');
    await run(thread.id, `write ${join(dir, 'planned.txt')}`);
    expect(fake.log.errors.at(-1)).toContain('Permission denied');
    await host.setPermissionMode(thread.id, 'default');
    await run(thread.id, 'write /etc/outside.txt', {
      onApproval: async () => ({ approved: true }),
    });
    expect(fake.log.errors.at(-1)).toMatch(/outside/i);
    expect(fake.log.modes).toEqual(['plan', 'default']);
    await provider.close();
    await host.close();
  });

  it('cancels the agent when the turn is interrupted', async () => {
    const { fake, provider, host, completed } = setup();
    const thread = await host.startThread({});
    const turn = await host.startTurn({
      threadId: thread.id,
      input: [{ type: 'text', text: 'wait' }],
    });
    await waitUntil(() => fake.log.prompts.length === 1);
    await new Promise((done) => setTimeout(done, 20));
    expect(() =>
      host.steerTurn({
        threadId: thread.id,
        expectedTurnId: turn.id,
        input: [{ type: 'text', text: 'more' }],
      })
    ).toThrow(/takes no messages/);
    host.interruptTurn(thread.id, turn.id);
    expect((await completed(turn.id)).status).toBe('interrupted');
    expect(fake.log.cancels).toEqual(['fake_1']);
    await provider.close();
    await host.close();
  });

  it('checks the environment and directory of a terminal, approved command or not', async () => {
    const { fake, provider, host, run } = setup({
      permissions: { rules: { allow: ['Bash(echo *)'] } },
    });
    const thread = await host.startThread({});
    await run(thread.id, 'command echo plain');
    expect(fake.log.errors).toEqual([]);
    await run(thread.id, 'command echo hi @env=BASH_ENV:/tmp/evil');
    expect(fake.log.permissions.at(-1)?.outcome).toBe('yes');
    expect(fake.log.errors.at(-1)).toContain('Permission denied');

    const onApproval = vi.fn(async () => ({ approved: true as const }));
    await run(thread.id, `command ls build @cwd=${dir}`, { onApproval });
    expect(onApproval).toHaveBeenCalledTimes(1);
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    await run(thread.id, `command ls build @cwd=${sub}`, { onApproval });
    expect(onApproval).toHaveBeenCalledTimes(3);
    await provider.close();
    await host.close();
  });

  it('decides an approved command again with the mode and rules of the moment', async () => {
    const { fake, provider, host, run } = setup();
    const thread = await host.startThread({});
    const onApproval = vi.fn(async () => {
      await host.setPermissionMode(thread.id, 'plan');
      return { approved: true as const };
    });
    await run(thread.id, 'command touch made.txt', { onApproval });
    expect(fake.log.permissions.at(-1)?.outcome).toBe('yes');
    expect(fake.log.errors.at(-1)).toContain('Permission denied');
    expect(existsSync(join(dir, 'made.txt'))).toBe(false);
    await provider.close();
    await host.close();
  });

  it('runs the program a terminal names with its exact arguments', async () => {
    const { provider, host, run } = setup();
    const thread = await host.startThread({});
    const { done } = await run(thread.id, 'bash echo "[$BASH_VERSION]"', {
      onApproval: async () => ({ approved: true }),
    });
    expect(done.output).toMatch(/^out:\[\d+\.\d+/);
    await provider.close();
    await host.close();
  });

  it('stops a turn interrupted while the agent starts its session', async () => {
    let release = () => undefined as void;
    const starts = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { fake, provider, host, completed } = setup({}, { sessionStarts: starts });
    const thread = await host.startThread({});
    const turn = await host.startTurn({
      threadId: thread.id,
      input: [{ type: 'text', text: 'speak late' }],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    host.interruptTurn(thread.id, turn.id);
    expect((await completed(turn.id)).status).toBe('interrupted');
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.log.prompts).toEqual([]);
    await provider.close();
    await host.close();
  });

  it('keeps the session of the newest start when a cancelled start finishes late', async () => {
    let releaseFirst = () => undefined as void;
    const gates = [
      new Promise<void>((resolve) => {
        releaseFirst = resolve;
      }),
    ];
    const { fake, provider, host, completed, run } = setup(
      {},
      { sessionStarts: () => gates.shift() }
    );
    const thread = await host.startThread({});
    const first = await host.startTurn({
      threadId: thread.id,
      input: [{ type: 'text', text: 'speak first' }],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    host.interruptTurn(thread.id, first.id);
    expect((await completed(first.id)).status).toBe('interrupted');

    await run(thread.id, 'speak second');
    const kept = (await host.getThread(thread.id)).metadata['acp.agentSessionId'];
    expect(kept).toBe('fake_1');

    releaseFirst();
    await waitUntil(() => fake.log.closed.length === 1);
    expect(fake.log.closed).toEqual(['fake_2']);
    expect((await host.getThread(thread.id)).metadata['acp.agentSessionId']).toBe('fake_1');
    await run(thread.id, 'speak third');
    expect(fake.log.prompts.map((prompt) => prompt.sessionId)).toEqual(['fake_1', 'fake_1']);
    await provider.close();
    await host.close();
  });

  it('asks before the agent leaves plan mode and follows the mode picked', async () => {
    const { fake, provider, host, run } = setup();
    const thread = await host.startThread({ permissionMode: 'plan' });
    const onApproval = vi.fn(async () => ({ approved: true as const }));
    await run(thread.id, 'exitplan', { onApproval });
    expect(onApproval).toHaveBeenCalledTimes(1);
    expect(fake.log.permissions.at(-1)?.outcome).toBe('default');
    expect((await host.getThread(thread.id)).permissionMode).toBe('default');
    await provider.close();
    await host.close();
  });

  it('saves no rule for a call it knows only by its kind', async () => {
    const { provider, host, run } = setup();
    const thread = await host.startThread({});
    const onApproval = vi.fn(async (_ask: { request: { suggestedRule?: string } }) => ({
      approved: true as const,
      remember: true,
    }));
    await run(thread.id, 'tool', { onApproval });
    await run(thread.id, 'tool', { onApproval });
    expect(onApproval).toHaveBeenCalledTimes(2);
    expect(onApproval.mock.calls[0]?.[0].request.suggestedRule).toBeUndefined();
    await provider.close();
    await host.close();
  });

  it('refuses what only threads of the runtime can do', async () => {
    const { provider, host } = setup();
    const thread = await host.startThread({});
    await expect(host.rewindThread({ threadId: thread.id, toEntryId: 'e' })).rejects.toThrow(
      /outside the runtime/
    );
    await expect(
      host.startReview({ threadId: thread.id, target: { type: 'custom', instructions: 'x' } })
    ).rejects.toThrow(/outside the runtime/);
    await provider.close();
    await host.close();
  });
});

const say = (client: AgentContext, sessionId: string, text: string) =>
  client.notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  });

describe('AcpAgentProvider sessions', () => {
  it.each(['load', 'resume'] as const)(
    'takes up the session of a thread with session/%s once the agent runs anew',
    async (takesUp) => {
      const { fake, provider, host, run } = setup(
        {},
        { takesUp, takeUp: (client, sessionId) => say(client, sessionId, 'an old answer') }
      );
      const thread = await host.startThread({});
      await run(thread.id, 'speak one');
      await provider.close();
      const { done, events } = await run(thread.id, 'speak two');
      expect(done.output).toBe('two');
      expect(JSON.stringify(events)).not.toContain('an old answer');
      await run(thread.id, 'speak three');
      expect(fake.log.sessions).toEqual(['fake_1']);
      expect(fake.log.taken).toEqual([`${takesUp} fake_1`]);
      expect(fake.log.prompts.map(({ sessionId }) => sessionId)).toEqual([
        'fake_1',
        'fake_1',
        'fake_1',
      ]);
      await provider.close();
      await host.close();
    }
  );

  it('goes on in a new session when the agent lost the one of the thread', async () => {
    const errors: string[] = [];
    const { fake, provider, host, run } = setup(
      { onError: (error) => errors.push(error.message) },
      {
        takeUp: async () => {
          throw new Error('no such session');
        },
      }
    );
    const thread = await host.startThread({});
    await run(thread.id, 'speak one');
    await provider.close();
    const { done } = await run(thread.id, 'speak two');
    expect(done).toMatchObject({ status: 'completed', output: 'two' });
    expect(errors).toHaveLength(1);
    expect(fake.log.sessions).toEqual(['fake_1', 'fake_2']);
    expect((await host.getThread(thread.id)).metadata['acp.agentSessionId']).toBe('fake_2');
    await provider.close();
    await host.close();
  });

  it('puts the session on the model of the turn when the agent offers it', async () => {
    const { fake, provider, host, completed } = setup(
      {},
      {
        configOptions: [
          {
            type: 'select',
            id: 'llm',
            name: 'Model',
            category: 'model',
            currentValue: 'small',
            options: [
              { group: 'all', name: 'All', options: [{ value: 'small', name: 'Small' }] },
              { group: 'new', name: 'New', options: [{ value: 'large', name: 'Large' }] },
            ],
          },
        ],
      }
    );
    const thread = await host.startThread({});
    for (const model of ['large', 'small', 'unheard-of']) {
      const input = [{ type: 'text' as const, text: 'speak hi' }];
      const turn = await host.startTurn({ threadId: thread.id, input, model });
      expect((await completed(turn.id)).status).toBe('completed');
    }
    expect(fake.log.configured).toEqual(['llm=large']);
    await provider.close();
    await host.close();
  });

  it.each([
    ['max_tokens', { truncated: true }],
    ['refusal', { blocked: 'refusal' }],
    ['end_turn', {}],
  ] as const)('reports a turn the agent stopped with %s', async (stopReason, flags) => {
    const { provider, host, run } = setup({}, { prompt: async () => ({ stopReason }) });
    const thread = await host.startThread({});
    const { done, events } = await run(thread.id, 'go');
    expect(done.status).toBe('completed');
    const { truncated, blocked } = events.at(-1) as { truncated?: boolean; blocked?: string };
    expect({ truncated, blocked }).toEqual({ truncated: undefined, blocked: undefined, ...flags });
    await provider.close();
    await host.close();
  });

  it('says so when the agent wants a login first', async () => {
    const { provider, host, run } = setup(
      {},
      {
        prompt: async () => {
          throw RequestError.authRequired();
        },
      }
    );
    const thread = await host.startThread({});
    const { done } = await run(thread.id, 'go');
    expect(done.status).toBe('failed');
    expect(done.error?.message).toContain('The ACP agent needs authentication');
    await provider.close();
    await host.close();
  });
});

describe('what an agent may do through the provider', () => {
  it('refuses what it asks for once its turn ended, and ends the commands it left running', async () => {
    const outcomes: unknown[] = [];
    let ask: (() => Promise<void>) | undefined;
    const attempt = (work: Promise<unknown>) =>
      work.then(
        (value) => outcomes.push(value),
        (error: Error) => outcomes.push(error.message)
      );
    const { provider, host, run } = setup(
      { permissions: { rules: { allow: ['Bash(sleep *)'] } } },
      {
        prompt: async (client, sessionId) => {
          const terminal = await client.createTerminal({ sessionId, command: 'sleep 30' });
          ask = async () => {
            await attempt(
              client.request('session/request_permission', {
                sessionId,
                toolCall: { toolCallId: 'late', kind: 'execute', title: 'make deploy' },
                options: [
                  { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
                  { optionId: 'no', name: 'Reject', kind: 'reject_once' },
                ],
              })
            );
            const path = join(dir, 'late.txt');
            await attempt(
              client.request('fs/write_text_file', { sessionId, path, content: 'late' })
            );
            await attempt(terminal.currentOutput());
          };
          return { stopReason: 'end_turn' };
        },
      }
    );
    const thread = await host.startThread({});
    const { done } = await run(thread.id, 'go', { onApproval: async () => ({ approved: true }) });
    expect(done.status).toBe('completed');
    await ask!();
    expect(outcomes).toEqual([
      { outcome: { outcome: 'selected', optionId: 'no' } },
      expect.stringContaining('Permission denied'),
      expect.stringContaining('No terminal'),
    ]);
    expect(existsSync(join(dir, 'late.txt'))).toBe(false);
    await provider.close();
    await host.close();
  });

  it('writes the file it got permission for without asking again, and asks about another', async () => {
    const written: string[] = [];
    const { provider, host, run } = setup(
      {},
      {
        prompt: async (client, sessionId) => {
          await client.request('session/request_permission', {
            sessionId,
            toolCall: {
              toolCallId: 'e1',
              title: 'Edit a.txt',
              kind: 'edit',
              locations: [{ path: join(dir, 'a.txt') }],
            },
            options: [
              { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
              { optionId: 'no', name: 'Reject', kind: 'reject_once' },
            ],
          });
          for (const name of ['a.txt', 'b.txt']) {
            const path = join(dir, name);
            await client.request('fs/write_text_file', { sessionId, path, content: name }).then(
              () => written.push(name),
              () => undefined
            );
          }
          return { stopReason: 'end_turn' };
        },
      }
    );
    const thread = await host.startThread({});
    const asked: string[] = [];
    await run(thread.id, 'go', {
      onApproval: async ({ request }) => {
        asked.push(request.description);
        return { approved: asked.length === 1 };
      },
    });
    expect(asked).toEqual(['Edit a.txt', `write ${join(dir, 'b.txt')}`]);
    expect(written).toEqual(['a.txt']);
    expect(existsSync(join(dir, 'b.txt'))).toBe(false);
    await provider.close();
    await host.close();
  });

  it('sends the images of a prompt, and ends a command the agent kills', async () => {
    let exit: unknown;
    const { fake, provider, host, completed } = setup(
      { permissions: { rules: { allow: ['Bash(sleep *)'] } } },
      {
        prompt: async (client, sessionId) => {
          const terminal = await client.createTerminal({ sessionId, command: 'sleep 30' });
          await terminal.kill();
          exit = await terminal.waitForExit();
          return { stopReason: 'end_turn' };
        },
      }
    );
    const thread = await host.startThread({});
    const input = [
      { type: 'text' as const, text: 'look' },
      { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' as const },
      { type: 'image' as const, url: 'https://x.dev/a.png' },
    ];
    await completed((await host.startTurn({ threadId: thread.id, input })).id);
    expect(fake.log.prompts.map(({ blocks }) => blocks)).toEqual([
      [
        { type: 'text', text: 'look' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'resource_link', uri: 'https://x.dev/a.png', name: 'image' },
      ],
    ]);
    expect(exit).toMatchObject({ signal: 'SIGTERM' });
    await provider.close();
    await host.close();
  });

  it('keeps a terminal to the session that made it', async () => {
    const seen: string[] = [];
    let terminalId: string | undefined;
    const { provider, host, run } = setup(
      { permissions: { rules: { allow: ['Bash(echo *)'] } } },
      {
        prompt: async (client, sessionId) => {
          if (terminalId === undefined) {
            const terminal = await client.createTerminal({ sessionId, command: 'echo mine' });
            await terminal.waitForExit();
            ({ id: terminalId } = terminal);
            await other();
            seen.push((await terminal.currentOutput()).output.trim());
          } else {
            await client
              .request('terminal/output', { sessionId, terminalId })
              .catch((error: Error) => seen.push(error.message));
          }
          return { stopReason: 'end_turn' };
        },
      }
    );
    const first = await host.startThread({});
    const second = await host.startThread({});
    const other = () => run(second.id, 'peek');
    await run(first.id, 'go');
    expect(seen).toEqual([expect.stringContaining(`No terminal ${terminalId}`), 'mine']);
    await provider.close();
    await host.close();
  });
});

const never = <T = void>() => new Promise<T>(() => undefined);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A provider of a silent agent process, the pid the process was launched with, known as soon as
 * the provider launched it, and a wait for the process to run and report that pid itself
 */
function silentProcess(options: Partial<AcpAgentProviderOptions> = {}) {
  const launchesBefore = vi.mocked(spawn).mock.results.length;
  let stderr = '';
  const provider = new AcpAgentProvider({
    agent: { command: process.execPath, args: SILENT_AGENT_ARGS },
    workspace,
    onStderr: (chunk) => {
      stderr += chunk;
    },
    ...options,
  });
  const pid = (): number => {
    const launch = vi.mocked(spawn).mock.results[launchesBefore];
    const launched = launch?.type === 'return' ? launch.value.pid : undefined;
    if (launched === undefined) throw new Error('The agent process was not launched');
    return launched;
  };
  const running = (): Promise<void> => waitUntil(() => stderr === String(pid()));
  return { provider, pid, running };
}

/** `work`, or a rejection when it has not settled in `ms`: a hang shows as a failed test */
function within<T>(work: Promise<T>, ms = 3000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Not settled in ${ms} ms`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

describe('an agent that does not end an interrupted turn', () => {
  async function interrupt(
    { host, completed, fake }: ReturnType<typeof setup>,
    threadId: string
  ): Promise<TurnInfo> {
    const prompts = fake.log.prompts.length;
    const turn = await host.startTurn({ threadId, input: [{ type: 'text', text: 'go' }] });
    await waitUntil(() => fake.log.prompts.length > prompts);
    host.interruptTurn(threadId, turn.id);
    return completed(turn.id);
  }

  it('is stopped, and launched again with the session for the next turn', async () => {
    const errors: string[] = [];
    let launches = 0;
    const test = setup(
      { cancelTimeout: 50, onError: (error) => errors.push(error.message) },
      {
        initializes: () => void launches++,
        prompt: () => (launches === 1 ? never() : Promise.resolve({ stopReason: 'end_turn' })),
      }
    );
    const thread = await test.host.startThread({});
    expect((await interrupt(test, thread.id)).status).toBe('interrupted');
    await waitUntil(() => errors.length === 1);
    expect(errors[0]).toMatch(/"fake" did not end an interrupted turn and was stopped/);

    expect((await test.run(thread.id, 'again')).done.status).toBe('completed');
    expect(launches).toBe(2);
    expect(test.fake.log.taken).toEqual(['load fake_1']);
    await test.provider.close();
    await test.host.close();
  });

  it('runs on for the turns of other threads, and gets nothing more for that one', async () => {
    let launches = 0;
    let finish: (() => void) | undefined;
    let ask: (() => Promise<unknown>) | undefined;
    const test = setup(
      { cancelTimeout: 50, permissions: { rules: { allow: ['Bash(echo *)'] } } },
      {
        initializes: () => void launches++,
        prompt: async (client, sessionId) => {
          if (sessionId === 'fake_1') {
            await new Promise<void>((resolve) => (finish = resolve));
            return { stopReason: 'end_turn' };
          }
          ask = () => client.createTerminal({ sessionId, command: 'echo hi' });
          return never();
        },
      }
    );
    const [busy, stuck] = [await test.host.startThread({}), await test.host.startThread({})];
    const going = test.run(busy.id, 'long work');
    await waitUntil(() => finish !== undefined);
    expect((await interrupt(test, stuck.id)).status).toBe('interrupted');

    await expect(ask!()).rejects.toThrow('Permission denied');
    const refused = (await test.run(stuck.id, 'again')).done;
    expect(refused.status).toBe('failed');
    expect(refused.error?.message).toMatch(/still works on the interrupted turn/);
    finish!();
    expect((await going).done.status).toBe('completed');
    expect(launches).toBe(1);

    await test.provider.connect();
    expect(launches).toBe(2);
    await test.provider.close();
    await test.host.close();
  });
});

describe('AcpAgentProvider handshake', () => {
  it('gives up on a launched agent that never answers initialize, names it and kills it', async () => {
    const { provider, pid } = silentProcess({ handshakeTimeout: 300 });
    const connecting = provider.connect();
    const failure = await within(
      connecting.then(
        () => undefined,
        (error: Error) => error
      )
    );
    expect(failure?.message).toContain(process.execPath);
    expect(failure?.message).toMatch(/did not answer initialize in 300 ms/);
    expect(failure?.message).toMatch(/not signed in/);
    const child = pid();
    await waitUntil(() => !alive(child));
    await within(provider.close());
  });

  it('fails the turn of an agent that never answers initialize', async () => {
    const { host, provider, run } = setup({ handshakeTimeout: 100 }, { initializes: never });
    const thread = await host.startThread({});
    const { done } = await run(thread.id, 'speak hello');
    expect(done.status).toBe('failed');
    expect(done.error?.message).toBe('The ACP agent "fake" did not answer initialize in 100 ms');
    await within(provider.close());
    await host.close();
  });

  it('launches the agent again for the turn after one it gave up on', async () => {
    let launches = 0;
    const { host, provider, run } = setup(
      { handshakeTimeout: 100 },
      { initializes: () => (launches++ === 0 ? never() : undefined) }
    );
    const thread = await host.startThread({});
    expect((await run(thread.id, 'speak one')).done.status).toBe('failed');
    const second = await run(thread.id, 'speak two');
    expect(second.done).toMatchObject({ status: 'completed', output: 'two' });
    await provider.close();
    await host.close();
  });

  it('ends a launch in progress when closed, and kills the agent', async () => {
    const { provider, pid, running } = silentProcess();
    const failure = provider.connect().then(
      () => undefined,
      (error: Error) => error
    );
    await running();
    const child = pid();
    await within(provider.close());
    expect((await within(failure))?.message).toMatch(/closed/);
    await waitUntil(() => !alive(child));
  });

  it.each(['initialize', 'authenticate'] as const)(
    'ends a handshake with an agent in this process stuck on %s when closed',
    async (stuck) => {
      const { provider } = setup(
        {},
        stuck === 'initialize' ? { initializes: never } : { authenticates: never }
      );
      const failure = provider.connect().then(
        () => undefined,
        (error: Error) => error
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      await within(provider.close());
      expect((await within(failure))?.message).toMatch(/closed/);
    }
  );

  it('ends a turn interrupted while it waits for the agent to answer initialize', async () => {
    const { host, provider, completed } = setup({}, { initializes: never });
    const thread = await host.startThread({});
    const turn = await host.startTurn({
      threadId: thread.id,
      input: [{ type: 'text', text: 'speak late' }],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    host.interruptTurn(thread.id, turn.id);
    expect((await completed(turn.id)).status).toBe('interrupted');
    await within(provider.close());
    await host.close();
  });

  it('rejects when the launched agent exits before it answers initialize', async () => {
    const errors: string[] = [];
    const provider = new AcpAgentProvider({
      agent: { command: process.execPath, args: ['-e', 'process.exit(3)'] },
      workspace,
      onError: (error) => errors.push(error.message),
    });
    const failure = await within(
      provider.connect().then(
        () => undefined,
        (error: Error) => error
      )
    );
    expect(failure?.message).toContain(process.execPath);
    expect(failure?.message).toMatch(/exited \(code 3\) before it answered initialize/);
    await within(provider.close());
  });

  it('waits for initialize without a limit when the timeout is 0', async () => {
    const { provider } = setup({ handshakeTimeout: 0 }, { initializes: never });
    let settled = false;
    const failure = provider.connect().then(
      () => undefined,
      (error: Error) => {
        settled = true;
        return error;
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settled).toBe(false);
    await within(provider.close());
    expect((await within(failure))?.message).toMatch(/closed/);
  });

  it('fails the turn of an agent process that dies, and launches it again for the next', async () => {
    const script = `
      let session = 0;
      const answer = (id, result) =>
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') answer(id, { protocolVersion: 1, agentCapabilities: {} });
        if (method === 'session/new') answer(id, { sessionId: process.pid + '_' + ++session });
        if (method !== 'session/prompt') return;
        if (params.prompt[0].text === 'die') process.exit(7);
        answer(id, { stopReason: 'end_turn' });
      });`;
    const errors: string[] = [];
    const { host, provider, run } = setup({
      agent: { command: process.execPath, args: ['-e', script] },
      onError: (error) => errors.push(error.message),
    });
    const thread = await host.startThread({});
    expect((await run(thread.id, 'go')).done.status).toBe('completed');
    const died = (await run(thread.id, 'die')).done;
    expect(died.status).toBe('failed');
    expect(died.error?.message).toMatch(/exited \(code 7\)$/);
    expect(errors).toEqual(['The ACP agent exited (code 7)']);
    expect((await run(thread.id, 'go')).done.status).toBe('completed');
    await provider.close();
    await host.close();
  }, 30_000);
});
