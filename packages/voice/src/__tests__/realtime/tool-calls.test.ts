import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import { Cogitator, tool, toolOutput } from '@cogitator-ai/core';
import type { ToolInvoker } from '@cogitator-ai/types';
import type { RealtimeSessionConfig, RealtimeTool, RealtimeToolContext } from '../../types';
import { until } from '../helpers';
import { FakeWebSocket } from './fake-ws';

vi.mock('ws', async () => (await import('./fake-ws')).fakeWsModule);

import { RealtimeSession } from '../../realtime/realtime-session';
import { createRealtimeTools } from '../../realtime/cogitator-tools';

type Provider = RealtimeSessionConfig['provider'];

interface GeminiResponses {
  functionResponses: Array<{ id: string; response: { result: unknown } | { error: string } }>;
}

const closers: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** Connects a session and hands back the server's side of it: calls to make, answers it got */
async function connect(provider: Provider, tools: RealtimeTool[], sessionId?: string) {
  const session = new RealtimeSession({
    provider,
    apiKey: 'key',
    tools,
    ...(sessionId !== undefined && { sessionId }),
  });
  closers.push(() => session.close());
  const connecting = session.connect();
  const ws = FakeWebSocket.last;
  ws.accept();
  if (provider === 'gemini') ws.receive({ setupComplete: {} });
  await connecting;
  ws.sent();

  const answers: Array<{ id: string; answer: unknown }> = [];
  const read = () => {
    for (const message of ws.sent()) {
      const item = message.item as { call_id: string; output: string } | undefined;
      if (item) answers.push({ id: item.call_id, answer: JSON.parse(item.output) });
      const responses = (message.toolResponse as GeminiResponses | undefined)?.functionResponses;
      for (const { id, response } of responses ?? []) {
        answers.push({ id, answer: 'result' in response ? response.result : response });
      }
    }
    return answers;
  };
  return {
    session,
    ws,
    call: (...calls: Array<[name: string, id: string, args: Record<string, unknown>]>) =>
      ws.receive(
        provider === 'gemini'
          ? { toolCall: { functionCalls: calls.map(([name, id, args]) => ({ id, name, args })) } }
          : {
              type: 'response.done',
              response: {
                status: 'completed',
                output: calls.map(([name, call_id, args]) => ({
                  type: 'function_call',
                  name,
                  call_id,
                  arguments: JSON.stringify(args),
                })),
              },
            }
      ),
    cancel: (...ids: string[]) => ws.receive({ toolCallCancellation: { ids } }),
    answers: async (count: number) => {
      await until(() => expect(read()).toHaveLength(count));
      return answers;
    },
    /** What was answered once the work already under way had time to finish */
    settled: async () => {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      return read();
    },
  };
}

function toolOf(name: string, execute: RealtimeTool['execute']): RealtimeTool {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: {} },
    execute,
  };
}

/** A tool that waits until its signal aborts, reporting the context it got. */
function hangingTool(contexts: RealtimeToolContext[]): RealtimeTool {
  return toolOf('wait', (_args, context) => {
    contexts.push(context);
    return new Promise((_resolve, reject) => {
      context.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  });
}

describe.each(['openai', 'gemini'] as const)('tool calls of a %s session', (provider) => {
  it('give the model only the content of a toolOutput result', async () => {
    const edit = toolOf('edit', async () =>
      toolOutput({
        content: { replacements: 1 },
        details: { diff: 'secret diff' },
        presentation: { label: 'Edit file' },
      })
    );
    const { call, answers } = await connect(provider, [edit]);
    call(['edit', 'call_1', {}]);
    expect(await answers(1)).toEqual([{ id: 'call_1', answer: { replacements: 1 } }]);
  });

  it('get the call id, the session id and a signal that aborts when the session closes', async () => {
    const contexts: RealtimeToolContext[] = [];
    const { session, call, settled } = await connect(provider, [hangingTool(contexts)], 'client-7');
    call(['wait', 'call_1', {}]);
    expect(contexts).toEqual([
      { callId: 'call_1', sessionId: 'client-7', signal: expect.any(AbortSignal) },
    ]);
    expect(contexts[0]!.signal.aborted).toBe(false);

    session.close();
    expect(contexts[0]!.signal.reason).toEqual(new Error('Realtime session closed'));
    expect(await settled()).toEqual([]);
  });

  it('are cancelled when the connection drops, and not answered on the next one', async () => {
    const contexts: RealtimeToolContext[] = [];
    const { session, ws, call } = await connect(provider, [hangingTool(contexts)]);
    call(['wait', 'call_1', {}]);
    ws.drop(1006, 'gone');
    expect(contexts[0]!.signal.reason).toEqual(new Error('Realtime connection closed (code 1006)'));

    const again = session.connect();
    const next = FakeWebSocket.last;
    next.accept();
    if (provider === 'gemini') next.receive({ setupComplete: {} });
    await again;
    expect(next.sent()).toHaveLength(1);
  });
});

describe('tool calls Gemini cancels', () => {
  it('are aborted and left out of the answer of their message', async () => {
    const contexts: RealtimeToolContext[] = [];
    let finish!: (result: string) => void;
    const slow = toolOf('slow', () => new Promise((resolve) => (finish = resolve)));
    const { call, cancel, answers } = await connect('gemini', [hangingTool(contexts), slow]);
    call(['wait', 'g1', {}], ['slow', 'g2', {}]);
    cancel('g1');
    expect(contexts[0]!.signal.aborted).toBe(true);
    finish('done');
    expect(await answers(1)).toEqual([{ id: 'g2', answer: 'done' }]);
  });

  it('get no answer even when they had finished and their message still runs', async () => {
    const contexts: RealtimeToolContext[] = [];
    const quick = toolOf('quick', async () => 'done');
    const { ws, call, cancel, settled } = await connect('gemini', [hangingTool(contexts), quick]);
    const send = vi.spyOn(ws, 'send');
    call(['wait', 'g1', {}], ['quick', 'g2', {}]);
    expect(await settled()).toEqual([]);
    cancel('g1', 'g2', 'unknown');
    await settled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('createRealtimeTools', () => {
  const deleteFile = vi.fn(async ({ path }: { path: string }) => `deleted ${path}`);
  const deleteTool = tool({
    name: 'delete_file',
    description: 'Delete a file',
    parameters: z.object({ path: z.string() }),
    requiresApproval: true,
    maxResultLength: 500,
    execute: deleteFile,
  });

  function runtime(options?: ConstructorParameters<typeof Cogitator>[0]) {
    const cogitator = new Cogitator(options);
    closers.push(() => cogitator.close());
    return cogitator;
  }

  const session = (
    options: Parameters<typeof createRealtimeTools>[2] = {},
    cogitator = runtime(),
    provider: Provider = 'openai'
  ) => connect(provider, createRealtimeTools(cogitator, [deleteTool], options), 'client-1');

  afterEach(() => deleteFile.mockClear());

  it('does not run a Gemini call cancelled while its approval waits', async () => {
    let approve: (() => void) | undefined;
    const { call, cancel, settled } = await session(
      {
        onApproval: () =>
          new Promise((resolve) => {
            approve = () => resolve({ approved: true });
          }),
      },
      runtime(),
      'gemini'
    );
    call(['delete_file', 'g10', { path: '/x' }]);
    await until(() => expect(approve).toBeDefined());
    cancel('g10');
    approve!();
    expect(await settled()).toEqual([]);
    expect(deleteFile).not.toHaveBeenCalled();
  });

  it('describes each tool with its JSON schema and result limit', () => {
    const [realtimeTool] = createRealtimeTools(runtime(), [deleteTool]);
    expect(realtimeTool).toMatchObject({
      name: 'delete_file',
      description: 'Delete a file',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      maxResultLength: 500,
    });
  });

  it.each(['openai', 'gemini'] as const)(
    'refuses a call of %s that needs approval when nobody can approve it',
    async (provider) => {
      const { call, answers } = await session({}, runtime(), provider);
      call(['delete_file', 'call_1', { path: '/etc/hosts' }]);
      expect(await answers(1)).toEqual([
        {
          id: 'call_1',
          answer: { error: 'Tool "delete_file" needs approval, and nobody approved this call' },
        },
      ]);
      expect(deleteFile).not.toHaveBeenCalled();
    }
  );

  it('asks onApproval with the call and runs it once approved', async () => {
    const onApproval = vi.fn(async () => ({ approved: true as const }));
    const { call, answers } = await session({ onApproval });

    call(['delete_file', 'call_2', { path: '/tmp/a' }]);
    const [answer] = await answers(1);

    expect(onApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: 'call_2',
        toolName: 'delete_file',
        arguments: { path: '/tmp/a' },
        agentId: 'voice',
        threadId: 'voice:client-1',
      }),
      expect.objectContaining({ callId: 'call_2', sessionId: 'client-1' })
    );
    expect(deleteFile).toHaveBeenCalledTimes(1);
    expect(answer).toEqual({ id: 'call_2', answer: 'deleted /tmp/a' });
  });

  it('passes the reason of a declined call to the model', async () => {
    const { call, answers } = await session({
      onApproval: async () => ({ approved: false, reason: 'not today' }),
    });

    call(['delete_file', 'call_3', { path: '/tmp/a' }]);
    const [answer] = await answers(1);

    expect(deleteFile).not.toHaveBeenCalled();
    expect(answer!.answer).toEqual({
      error: 'The user declined this tool call: not today',
    });
  });

  it('lets the guardrails decide when no onApproval is given', async () => {
    const onToolApproval = vi.fn(async (_toolName: string) => true);
    const { call, answers } = await session(
      {},
      runtime({ guardrails: { enabled: true, onToolApproval } })
    );

    call(['delete_file', 'call_4', { path: '/tmp/b' }]);
    const [answer] = await answers(1);

    expect(onToolApproval).toHaveBeenCalledTimes(1);
    expect(onToolApproval.mock.calls[0]![0]).toBe('delete_file');
    expect(answer!.answer).toBe('deleted /tmp/b');
  });

  it('validates the arguments against the tool schema before running it', async () => {
    const { call, answers } = await session({ onApproval: async () => ({ approved: true }) });

    call(['delete_file', 'call_5', { path: 42 }]);
    const [answer] = await answers(1);

    expect(deleteFile).not.toHaveBeenCalled();
    expect(JSON.stringify(answer!.answer)).toContain('error');
  });

  it('keeps the tool timeout', async () => {
    const slow = tool({
      name: 'slow',
      description: 'Slow tool',
      parameters: z.object({}),
      timeout: 20,
      execute: () => new Promise<string>(() => {}),
    });
    const { call, answers } = await connect('openai', createRealtimeTools(runtime(), [slow]));
    call(['slow', 'call_6', {}]);
    const [answer] = await answers(1);

    expect(answer!.answer).toEqual({
      error: 'Tool "slow" timed out after 20ms',
    });
  });

  it('hands the invoker the call id, signal, session thread and options', async () => {
    const invokeTool = vi.fn<ToolInvoker['invokeTool']>(async (t) => ({
      callId: 'call_7',
      name: t.name,
      result: 'ok',
    }));
    const onApproval = vi.fn(async () => ({ approved: true as const }));
    const [realtimeTool] = createRealtimeTools({ invokeTool }, [deleteTool], {
      agentId: 'phone',
      userId: 'u1',
      onApproval,
    });
    const signal = new AbortController().signal;
    const context = { callId: 'call_7', signal, sessionId: 's1' };

    await expect(realtimeTool!.execute({ path: '/x' }, context)).resolves.toBe('ok');

    const options = invokeTool.mock.calls[0]![2]!;
    expect(options).toEqual({
      toolCallId: 'call_7',
      agentId: 'phone',
      signal,
      threadId: 'voice:s1',
      userId: 'u1',
      onApproval: expect.any(Function),
    });
    const request = {
      toolCallId: 'call_7',
      toolName: 'delete_file',
      arguments: { path: '/x' },
      description: 'Delete a file',
    };
    await options.onApproval!(request);
    expect(onApproval).toHaveBeenCalledWith(request, context);
  });

  it('chooses the user per call and passes the agent for its gates', async () => {
    const invokeTool = vi.fn<ToolInvoker['invokeTool']>(async (t) => ({
      callId: 'c',
      name: t.name,
      result: null,
    }));
    const agent = { id: 'a1', name: 'concierge', model: 'mock/m', config: {} };
    const [realtimeTool] = createRealtimeTools({ invokeTool }, [deleteTool], {
      agent,
      userId: ({ sessionId }) => `user-of-${sessionId}`,
    });
    const signal = new AbortController().signal;

    await realtimeTool!.execute({ path: '/x' }, { callId: 'c', signal, sessionId: 's9' });

    expect(invokeTool.mock.calls[0]![2]).toEqual({
      toolCallId: 'c',
      agentId: 'a1',
      agent,
      signal,
      threadId: 'voice:s9',
      userId: 'user-of-s9',
    });
  });

  it('leaves the thread out without a session id, or uses the threadId option', async () => {
    const invokeTool = vi.fn<ToolInvoker['invokeTool']>(async (t) => ({
      callId: 'c',
      name: t.name,
      result: null,
    }));
    const signal = new AbortController().signal;

    const [plain] = createRealtimeTools({ invokeTool }, [deleteTool]);
    await plain!.execute({ path: '/x' }, { callId: 'c', signal });
    expect(invokeTool.mock.calls[0]![2]).toEqual({ toolCallId: 'c', agentId: 'voice', signal });

    const [threaded] = createRealtimeTools({ invokeTool }, [deleteTool], {
      threadId: (context) => `calls:${context.callId}`,
    });
    await threaded!.execute({ path: '/x' }, { callId: 'c', signal, sessionId: 's1' });
    expect(invokeTool.mock.calls[1]![2]).toMatchObject({ threadId: 'calls:c' });
  });
});
