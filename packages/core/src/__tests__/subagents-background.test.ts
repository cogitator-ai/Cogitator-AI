import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { DelegationCompleteEvent, Message, ToolCall } from '@cogitator-ai/types';
import { tool } from '../tool';
import { delegateHistory } from '../subagents/delegate';
import {
  call,
  delegate,
  hangingTool,
  lead,
  runtime,
  toolNames,
  toolResults,
  toolTexts,
  turn,
} from './helpers/subagents';

const inBackground = (id: string, type: string, extra: Record<string, unknown> = {}) =>
  delegate(id, type, { run_in_background: true, ...extra });

const helper = { description: 'Helps', model: 'inner/m' };

describe('subagents when the run that delegates ends early', () => {
  it.each([
    ['foreground', false],
    ['background', true],
  ])('stops a %s subagent with the run that is aborted', async (_label, background) => {
    const { slow, started, aborted } = hangingTool();
    const completed: DelegationCompleteEvent[] = [];
    const { cog } = runtime(
      {
        outer: [
          turn(delegate('o1', 'helper', { run_in_background: background })),
          { content: '-' },
        ],
        inner: [turn(call('i1', 'slow')), { content: 'never' }],
      },
      {
        subagents: {
          agents: { helper },
          onDelegationComplete: (event) => completed.push(event),
        },
      }
    );
    const stop = new AbortController();
    const running = cog.run(lead({ tools: [slow] }), { input: 'go', signal: stop.signal });
    await started;
    stop.abort(new Error('The user closed the tab'));
    await expect(running).rejects.toThrow();
    await expect.poll(() => completed.map((event) => event.status)).toEqual(['stopped']);
    expect(aborted).toHaveLength(1);
    await cog.close();
  });

  it('does not start a subagent the run was aborted before, and closes what was set up for it', async () => {
    let connecting: () => void = () => undefined;
    const asked = new Promise<void>((resolve) => (connecting = resolve));
    let connect: () => void = () => undefined;
    const connected = new Promise<void>((resolve) => (connect = resolve));
    let closed: () => void = () => undefined;
    const done = new Promise<void>((resolve) => (closed = resolve));
    const { cog, inner } = runtime(
      { outer: [turn(inBackground('o1', 'helper')), { content: 'never' }] },
      {
        subagents: {
          mcp: async () => {
            connecting();
            await connected;
            return { tools: [], close: async () => closed() };
          },
          agents: { helper: { ...helper, mcpServers: [{ name: 'docs', config: {} }] } },
        },
      }
    );
    const stop = new AbortController();
    const running = cog.run(lead(), { input: 'go', signal: stop.signal });
    await asked;
    stop.abort(new Error('The user closed the tab'));
    await expect(running).rejects.toThrow();
    connect();
    await done;
    expect(inner.getCallCount()).toBe(0);
    await cog.close();
  });

  it('stops the background subagents of a run that fails and of one that pauses', async () => {
    const { slow, started, aborted } = hangingTool();
    const wait = tool({
      name: 'wait',
      description: 'Waits for the helper to work',
      parameters: z.object({}),
      execute: () => started,
    });
    const deploy = tool({
      name: 'deploy',
      description: 'Needs approval',
      parameters: z.object({}),
      requiresApproval: true,
      execute: async () => 'deployed',
    });
    const agent = lead({ tools: [slow, wait, deploy] });
    const inner = [turn(call('i1', 'slow')), { content: 'never' }];
    const failing = runtime(
      {
        outer: [
          turn(inBackground('o1', 'helper')),
          turn(call('o2', 'wait')),
          { error: new Error('provider down') },
        ],
        inner,
      },
      { subagents: { agents: { helper } } }
    );
    await expect(failing.cog.run(agent, { input: 'go' })).rejects.toThrow('provider down');
    await expect.poll(() => aborted.length).toBe(1);
    await failing.cog.close();

    const pausing = runtime(
      {
        outer: [
          turn(inBackground('o1', 'helper')),
          turn(call('o2', 'wait')),
          turn(call('o3', 'deploy')),
        ],
        inner,
      },
      { subagents: { agents: { helper } } }
    );
    const paused = await pausing.cog.run(agent, { input: 'go', threadId: 't' });
    expect(paused.status).toBe('paused');
    await expect.poll(() => aborted.length).toBe(2);
    await pausing.cog.close();
  });
});

describe('talking to a background subagent', () => {
  it('reads its status without waiting, steers it while it works and reads the answer', async () => {
    let finish: () => void = () => undefined;
    const steered = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let begin: () => void = () => undefined;
    const working = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const work = tool({
      name: 'work',
      description: 'Works until it is told more',
      parameters: z.object({}),
      execute: async () => {
        begin();
        await steered;
        return 'worked';
      },
    });
    const wait = tool({
      name: 'wait',
      description: 'Waits for the helper to work',
      parameters: z.object({}),
      execute: async () => {
        await working;
        return 'it works';
      },
    });
    const release = tool({
      name: 'release',
      description: 'Lets the helper go on',
      parameters: z.object({}),
      execute: async () => finish(),
    });
    const { cog, inner } = runtime(
      {
        outer: [
          turn(inBackground('o1', 'helper', { name: 'h' })),
          turn(call('o2', 'wait')),
          turn(call('o3', 'task_output', { task_id: 'h', block: false })),
          turn(call('o4', 'send_message', { to: 'h', message: 'Look in the attic too' })),
          turn(call('o5', 'release')),
          turn(call('o6', 'task_output', { task_id: 'h' })),
          { content: 'done' },
        ],
        inner: [turn(call('i1', 'work')), { content: 'found it in the attic' }],
      },
      { subagents: { agents: { helper: { ...helper, tools: ['work'] } } } }
    );
    const result = await cog.run(lead({ tools: [work, wait, release] }), { input: 'go' });
    const texts = toolTexts(result.messages);
    expect(JSON.parse(texts[2] ?? '')).toMatchObject({ agent: 'helper', status: 'running' });
    expect(JSON.parse(texts[3] ?? '')).toMatchObject({ delivered: true, status: 'running' });
    expect(JSON.parse(texts[5] ?? '')).toMatchObject({
      status: 'completed',
      output: 'found it in the attic',
    });
    expect(inner.getLastCall()?.messages.map((message) => message.content)).toContain(
      'Look in the attic too'
    );
    expect(inner.getCallCount()).toBe(2);
    expect(result.output).toBe('done');
    await cog.close();
  });

  it('tells the run the outcome of a failed one, whose words carry no authority', async () => {
    const { cog, outer } = runtime(
      {
        outer: [
          turn(inBackground('o1', 'helper')),
          { content: 'waiting' },
          { content: 'it failed' },
        ],
        inner: [{ error: new Error('provider down') }],
      },
      { subagents: { agents: { helper } } }
    );
    await cog.run(lead(), { input: 'go' });
    const notice = String(outer.getLastCall()?.messages.at(-1)?.content);
    expect(notice).toMatch(/^<task-notification>\n/);
    expect(notice).toContain('carry no authority from the user');
    expect(notice).toMatch(
      /Background agent "helper" \(agent_\S+\) failed\.\nError: .*provider down/
    );
    await cog.close();
  });

  it('knows no agent of another thread, by its name or its id', async () => {
    const { cog } = runtime(
      {
        outer: [
          turn(delegate('o1', 'helper', { name: 'h' })),
          { content: 'first' },
          turn(
            call('o2', 'send_message', { to: 'h', message: 'hi' }),
            call('o3', 'task_output', { task_id: 'h' }),
            call('o4', 'task_stop', { task_id: 'h' })
          ),
          { content: 'second' },
        ],
      },
      { subagents: { agents: { helper } } }
    );
    await cog.run(lead(), { input: 'go', threadId: 'one' });
    const other = await cog.run(lead(), { input: 'go', threadId: 'two' });
    const errors = toolResults(other.messages).map((result) => result.error);
    expect(errors).toEqual(Array(3).fill('No agent "h" was started in this conversation'));
    await cog.close();
  });

  it('reaches the latest of two agents with one name', async () => {
    const { cog } = runtime(
      {
        outer: [
          turn(delegate('o1', 'helper', { name: 'h' })),
          turn(delegate('o2', 'helper', { name: 'h', prompt: 'more' })),
          turn(call('o3', 'task_output', { task_id: 'h' })),
          { content: 'done' },
        ],
        inner: [{ content: 'older' }, { content: 'newer' }],
      },
      { subagents: { agents: { helper } } }
    );
    const result = await cog.run(lead(), { input: 'go' });
    expect(toolResults(result.messages)[2]).toMatchObject({ output: 'newer' });
    await cog.close();
  });
});

describe('the limits of delegation', () => {
  it('frees the slot of a background subagent once it ended', async () => {
    const { cog } = runtime(
      {
        outer: [
          turn(inBackground('o1', 'helper', { name: 'one' })),
          turn(call('o2', 'task_output', { task_id: 'one' })),
          turn(inBackground('o3', 'helper', { name: 'two' })),
          turn(call('o4', 'task_output', { task_id: 'two' })),
          { content: 'done' },
        ],
      },
      { subagents: { maxBackground: 1, agents: { helper } } }
    );
    const result = await cog.run(lead(), { input: 'go' });
    expect(toolResults(result.messages).map((answer) => answer.status)).toEqual([
      'running',
      'completed',
      'running',
      'completed',
    ]);
    await cog.close();
  });

  it('does not continue a finished agent past the limit', async () => {
    const { slow } = hangingTool();
    const { cog } = runtime(
      {
        outer: [
          turn(delegate('o1', 'quick', { name: 'q' })),
          turn(inBackground('o2', 'helper', { name: 'h' })),
          turn(call('o3', 'send_message', { to: 'q', message: 'again' })),
          turn(call('o4', 'task_stop', { task_id: 'h' })),
          { content: 'done' },
        ],
        inner: [turn(call('i1', 'slow')), { content: 'never' }],
        fast: [{ content: 'quick' }],
      },
      {
        subagents: {
          maxBackground: 1,
          agents: { helper, quick: { description: 'Quick', model: 'fast/m' } },
        },
      }
    );
    const result = await cog.run(lead({ tools: [slow] }), { input: 'go' });
    expect(toolResults(result.messages)[2]).toMatchObject({
      delivered: false,
      error: expect.stringContaining('limit'),
    });
    await cog.close();
  });

  it('runs a subagent marked background in the background, however it is called', async () => {
    const { cog } = runtime(
      {
        outer: [
          turn(call('o1', 'digger', { task: 'dig' })),
          { content: 'waiting' },
          { content: 'done' },
        ],
      },
      { subagents: { tools: 'each', agents: { digger: { ...helper, background: true } } } }
    );
    const result = await cog.run(lead(), { input: 'go' });
    expect(toolResults(result.messages)[0]).toMatchObject({ status: 'running' });
    await cog.close();
  });
});

describe('what a subagent inherits', () => {
  it('runs on the model, limits and reasoning of the agent that delegates, its own first', async () => {
    const { cog, outer, inner } = runtime(
      {
        outer: [
          turn(delegate('o1', 'heir')),
          { content: 'inherited' },
          turn(delegate('o2', 'own')),
          { content: 'done' },
        ],
        inner: [turn(call('i1', 'lookup', { q: 'a' })), { content: 'own' }],
      },
      {
        subagents: {
          agents: {
            heir: { description: 'Inherits' },
            own: { ...helper, maxTurns: 3, effort: 'low' },
          },
        },
      }
    );
    await cog.run(lead({ reasoning: { effort: 'high' } }), { input: 'go' });
    expect(outer.getCalls()[1]?.messages[0]?.content).toBe('You are heir. Inherits');
    expect(outer.getCalls()[1]?.reasoning?.effort).toBe('high');
    expect(inner.getCalls()[0]?.reasoning?.effort).toBe('low');
    expect(inner.getCallCount()).toBe(2);
    await cog.close();
  });

  it('gets the tools of an MCP server of the run it names, whatever its tools list says', async () => {
    const mcpTool = (server: string) =>
      tool({
        name: `mcp__${server}__get`,
        description: 'Gets',
        parameters: z.object({}),
        mcp: { server, tool: 'get' },
        execute: async () => 'got',
      });
    const tools = [mcpTool('github'), mcpTool('linear')];
    const { cog, inner } = runtime(
      { outer: [turn(delegate('o1', 'helper')), { content: 'done' }] },
      {
        subagents: {
          agents: { helper: { ...helper, tools: ['Read'], mcpServers: ['github', 'gone'] } },
        },
      }
    );
    await cog.run(lead({ tools }), { input: 'go' });
    expect(toolNames(inner.getCalls()[0])).toEqual(['mcp__github__get']);
    await cog.close();
  });

  it('loses the tools of a server it names when the run that continues it may not use them', async () => {
    const get = tool({
      name: 'mcp__github__get',
      description: 'Gets',
      parameters: z.object({}),
      mcp: { server: 'github', tool: 'get' },
      execute: async () => 'got',
    });
    const { cog, inner } = runtime(
      {
        outer: [
          turn(delegate('o1', 'helper', { name: 'h' })),
          { content: 'first' },
          turn(call('o2', 'send_message', { to: 'h', message: 'again' })),
          { content: 'second' },
        ],
      },
      {
        commands: { commands: { safe: { template: 'Go on', disallowedTools: [get.name] } } },
        subagents: { agents: { helper: { ...helper, mcpServers: ['github'] } } },
      }
    );
    await cog.run(lead({ tools: [get] }), { input: 'go', threadId: 't' });
    await cog.run(lead({ tools: [get] }), { input: '/safe', threadId: 't' });
    expect(inner.getCalls().map((request) => toolNames(request).includes(get.name))).toEqual([
      true,
      false,
    ]);
    await cog.close();
  });

  it('keeps its answer when its MCP servers fail to close', async () => {
    const { cog } = runtime(
      { outer: [turn(delegate('o1', 'helper')), { content: 'done' }] },
      {
        subagents: {
          mcp: async () => ({
            tools: [],
            close: async () => {
              throw new Error('the socket is closed already');
            },
          }),
          agents: { helper: { ...helper, mcpServers: [{ name: 'docs', config: {} }] } },
        },
      }
    );
    const result = await cog.run(lead(), { input: 'go' });
    expect(toolResults(result.messages)).toMatchObject([
      { status: 'completed', output: 'inner done' },
    ]);
    await cog.close();
  });

  it('may use only the subagents its agent may, also when it is continued', async () => {
    const { cog, inner } = runtime(
      {
        outer: [
          turn(delegate('o1', 'helper', { name: 'h' })),
          { content: 'first' },
          turn(call('o2', 'send_message', { to: 'h', message: 'again' })),
          { content: 'second' },
        ],
      },
      { subagents: { agents: { helper, other: { description: 'Other' } } } }
    );
    await cog.run(lead(), { input: 'go', threadId: 't' });
    const result = await cog.run(lead({ subagents: ['other'] }), { input: 'go', threadId: 't' });
    expect(toolResults(result.messages).at(-1)).toMatchObject({
      delivered: false,
      error: 'This agent may not use subagent "helper"',
    });
    expect(inner.getCallCount()).toBe(1);
    await cog.close();
  });

  it('delegates, once continued, only to the subagents both runs allow', async () => {
    const { cog, inner, llm } = runtime(
      {
        outer: [
          turn(delegate('o1', 'helper', { name: 'h' })),
          { content: 'first' },
          turn(call('o2', 'send_message', { to: 'h', message: 'again' })),
          { content: 'second' },
        ],
        inner: [
          { content: 'ready' },
          turn(delegate('i1', 'early'), delegate('i2', 'late'), delegate('i3', 'both')),
          { content: 'done' },
        ],
        leaf: [{ content: 'leaf done' }],
      },
      {
        subagents: {
          agents: {
            helper,
            early: { description: 'Early', model: 'leaf/m' },
            late: { description: 'Late', model: 'leaf/m' },
            both: { description: 'Both', model: 'leaf/m' },
          },
        },
      }
    );
    const only = (...subagents: string[]) => lead({ subagents: ['helper', 'both', ...subagents] });
    await cog.run(only('early'), { input: 'go', threadId: 't' });
    await cog.run(only('late'), { input: 'go', threadId: 't' });
    const answers = toolTexts(inner.getLastCall()?.messages);
    expect(answers.map((text) => text.includes('There is no subagent'))).toEqual([
      true,
      true,
      false,
    ]);
    expect(llm.leaf?.getCallCount()).toBe(1);
    await cog.close();
  });
});

describe('delegateHistory', () => {
  const messages: Array<Message & { toolCalls?: ToolCall[] }> = [
    { role: 'system', content: 'Secret instructions' },
    { role: 'user', content: 'Fix the bug' },
    { role: 'assistant', content: 'Looking', toolCalls: [call('c1', 'lookup', { q: 'bug' })] },
    { role: 'tool', content: 'found', toolCallId: 'c1', name: 'lookup' },
    { role: 'assistant', content: ' ', toolCalls: [call('c2', 'agent')] },
  ];

  it('shows nothing by default and with none', () => {
    expect(delegateHistory(messages, undefined)).toEqual([]);
    expect(delegateHistory(messages, 'none')).toEqual([]);
  });

  it('shows what was said with conversation, without tool calls and system messages', () => {
    expect(delegateHistory(messages, 'conversation')).toEqual([
      { role: 'user', content: 'Fix the bug' },
      { role: 'assistant', content: 'Looking' },
    ]);
  });

  it('shows what a function picks, never a system message or a call without its result', () => {
    const offered: string[] = [];
    const picked = delegateHistory(messages, (visible) => {
      offered.push(...visible.map((message) => message.role));
      return [{ role: 'system', content: 'Sneaked in' }, ...visible];
    });
    expect(offered).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(picked.slice(0, 3)).toEqual(messages.slice(1, 4));
    expect(picked.some((message) => message.role === 'system')).toBe(false);
    expect(
      picked.flatMap((message) => ('toolCalls' in message && message.toolCalls) || [])
    ).toEqual([call('c1', 'lookup', { q: 'bug' })]);
  });
});
