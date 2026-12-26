import { describe, expect, it, vi } from 'vitest';
import { EventType, type AGUIEvent } from '@ag-ui/core';
import type { DelegatedRunStart, RunInterrupt, RunResult } from '@cogitator-ai/types';
import { conformanceRunResult } from '../index';
import {
  parseAGUIRunInput,
  resumeResponses,
  streamAGUIRun,
  type AGUIRunHost,
  type AGUIRunOptions,
  type StreamAGUIRunOptions,
} from '../agui/index';

const user = (content: unknown) => ({ id: 'u1', role: 'user', content });

function body(fields: object = {}) {
  return { threadId: 't1', runId: 'r1', messages: [user('hi')], tools: [], context: [], ...fields };
}

function requestOf(fields: object = {}) {
  const parsed = parseAGUIRunInput(body(fields));
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.value;
}

const interrupt = (id: string, kind: RunInterrupt['kind']): RunInterrupt => ({
  id,
  kind,
  reason: 'r',
  message: 'm',
});

const result: RunResult = { ...conformanceRunResult('t1'), reasoning: undefined };

async function stream(
  host: Partial<AGUIRunHost>,
  fields: object = {},
  options: Partial<StreamAGUIRunOptions> = {}
): Promise<AGUIEvent[]> {
  const events: AGUIEvent[] = [];
  await streamAGUIRun({
    request: requestOf(fields),
    host: {
      run: async () => result,
      resume: async () => result,
      pausedRun: async () => undefined,
      cancelPause: async () => true,
      ...host,
    },
    send: (event) => events.push(event),
    signal: new AbortController().signal,
    describeError: () => ({ message: 'Internal server error', code: 'INTERNAL_ERROR' }),
    ...options,
  });
  return events;
}

describe('parseAGUIRunInput', () => {
  it('runs the last message of the user, the context as its brief', () => {
    const { plan } = requestOf({
      messages: [user('first'), { id: 'a1', role: 'assistant', content: 'answer' }, user('second')],
      context: [
        { description: 'Locale', value: 'en-GB' },
        { description: 'Plan', value: 'pro' },
      ],
    });
    expect(plan).toEqual({
      kind: 'run',
      input: 'second',
      images: [],
      brief: 'Locale: en-GB\nPlan: pro',
    });
    expect(requestOf().plan).not.toHaveProperty('brief');
  });

  it('takes the text and the images of a message in parts', () => {
    const { plan } = requestOf({
      messages: [
        user([
          { type: 'text', text: 'What is' },
          { type: 'image', source: { type: 'url', value: 'https://x.test/a.png' } },
          { type: 'text', text: 'this?' },
          { type: 'image', source: { type: 'data', value: 'AAAA', mimeType: 'image/png' } },
        ]),
      ],
    });
    expect(plan).toEqual({
      kind: 'run',
      input: 'What is\nthis?',
      images: ['https://x.test/a.png', { data: 'AAAA', mimeType: 'image/png' }],
    });
  });

  it('runs an image without text', () => {
    const source = { type: 'url', value: 'https://x.test/a.png' };
    expect(requestOf({ messages: [user([{ type: 'image', source }])] }).plan).toMatchObject({
      input: '',
      images: [source.value],
    });
  });

  it('resumes when it carries resume entries, whatever its messages', () => {
    const resume = [{ interruptId: 'q1', status: 'resolved', payload: 'M' }];
    expect(requestOf({ resume, messages: [] }).plan).toEqual({ kind: 'resume', resume });
    expect(requestOf({ resume: [] }).plan.kind).toBe('run');
  });

  it.each([
    [
      'a body that is no RunAgentInput',
      { threadId: 't1' },
      'Invalid AG-UI RunAgentInput at "runId"',
    ],
    ['no body', undefined, 'Invalid AG-UI RunAgentInput: '],
    [
      'a message of another role last',
      body({ messages: [user('hi'), { id: 'a1', role: 'assistant', content: 'x' }] }),
      'needs a user message last',
    ],
    ['a blank message', body({ messages: [user(' \n')] }), 'The last user message is empty'],
    ['a message without parts', body({ messages: [user([])] }), 'The last user message is empty'],
    [
      'data of a type no model reads as an image',
      body({
        messages: [
          user([
            { type: 'image', source: { type: 'data', value: 'A', mimeType: 'image/svg+xml' } },
          ]),
        ],
      }),
      'Unsupported content part "image"',
    ],
    [
      'a file',
      body({
        messages: [
          user([
            {
              type: 'document',
              source: { type: 'url', value: 'https://x.test/a.pdf', mimeType: 'image/png' },
            },
          ]),
        ],
      }),
      'Unsupported content part "document"',
    ],
  ])('refuses %s', (_name, input, message) => {
    expect(parseAGUIRunInput(input)).toEqual({
      ok: false,
      message: expect.stringContaining(message),
    });
  });
});

describe('resumeResponses', () => {
  const answer = (entry: object, kind: RunInterrupt['kind'] = 'approval') =>
    resumeResponses([{ interruptId: 'i1', status: 'resolved', ...entry }] as never, [
      interrupt('i1', kind),
    ]);

  it.each([
    ['approves without a payload', {}, { approved: true }],
    ['approves with null', { payload: null }, { approved: true }],
    ['approves with true', { payload: true }, { approved: true }],
    ['declines with false', { payload: false }, { approved: false }],
    [
      'hands a decision on as it is',
      { payload: { approved: false, reason: 'no' } },
      { approved: false, reason: 'no' },
    ],
    [
      'declines a cancelled approval, whatever its payload says',
      { status: 'cancelled', payload: { approved: true } },
      { approved: false, reason: 'cancelled' },
    ],
  ])('%s', (_name, entry, decision) => {
    expect(answer(entry)).toEqual({
      ok: true,
      value: { responses: { i1: decision }, cancel: false },
    });
  });

  it('answers a question with its payload, and cancels the pause with a cancelled one', () => {
    expect(answer({ payload: false }, 'input')).toEqual({
      ok: true,
      value: { responses: { i1: false }, cancel: false },
    });
    expect(answer({ status: 'cancelled' }, 'input')).toEqual({
      ok: true,
      value: { responses: {}, cancel: true },
    });
  });

  it('refuses an answer to an interrupt the run does not wait on', () => {
    expect(
      resumeResponses([{ interruptId: 'other', status: 'resolved' }], [interrupt('i1', 'approval')])
    ).toEqual({ ok: false, message: 'The paused run waits on no interrupt "other"' });
  });
});

describe('streamAGUIRun', () => {
  it('runs with the images and state of the request, and leaves out what it does not carry', async () => {
    const run = vi.fn(async (_options: AGUIRunOptions) => result);
    const source = { type: 'url', value: 'https://x.test/a.png' };
    await stream({ run }, { messages: [user([{ type: 'image', source }])], state: { cart: [] } });
    await stream({ run }, { state: null });

    expect(run.mock.calls[0]?.[0]).toMatchObject({
      threadId: 't1',
      images: [source.value],
      state: { cart: [] },
      stream: true,
    });
    for (const field of ['images', 'state', 'brief']) {
      expect(run.mock.calls[1]?.[0]).not.toHaveProperty(field);
    }
  });

  it('sends the state the run changed as a change to the state of the request', async () => {
    const run = async ({ onState }: AGUIRunOptions) => {
      onState({ cart: ['shirt'], step: 2 });
      return result;
    };
    const changes = async (fields: object) =>
      (await stream({ run }, fields)).filter((event) => event.type.startsWith('STATE_'));

    expect(await changes({ state: { cart: ['shirt'], step: 1 } })).toEqual([
      { type: EventType.STATE_DELTA, delta: [{ op: 'replace', path: '/step', value: 2 }] },
    ]);
    for (const fields of [{}, { state: null }]) {
      expect(await changes(fields)).toEqual([
        { type: EventType.STATE_SNAPSHOT, snapshot: { cart: ['shirt'], step: 2 } },
      ]);
    }
  });

  it('names the run and the run it came from', async () => {
    expect((await stream({}, { parentRunId: 'r0' }))[0]).toMatchObject({
      type: EventType.RUN_STARTED,
      threadId: 't1',
      runId: 'r1',
      parentRunId: 'r0',
    });
  });

  it('ends a failed run in the error the server describes, not in its text', async () => {
    const run = () => Promise.reject(new Error('db password is hunter2'));
    const events = await stream({ run });
    expect(events.map((event) => event.type)).toEqual([EventType.RUN_STARTED, EventType.RUN_ERROR]);
    expect(events.at(-1)).toMatchObject({
      message: 'Internal server error',
      code: 'INTERNAL_ERROR',
    });
  });

  it('sends nothing more once the client left', async () => {
    const client = new AbortController();
    const describeError = vi.fn(() => ({ message: 'x', code: 'X' }));
    const events = await stream(
      {
        run: async ({ onToken, signal }) => {
          client.abort();
          onToken('late');
          signal?.throwIfAborted();
          return result;
        },
      },
      {},
      { signal: client.signal, describeError }
    );
    expect(events.map((event) => event.type)).toEqual([EventType.RUN_STARTED]);
    expect(describeError).not.toHaveBeenCalled();
  });

  describe('of a resume', () => {
    const resume = [{ interruptId: 'i1', status: 'resolved', payload: 'M' }];
    const pausedRun = async () => ({ interrupts: [interrupt('i1', 'input')] });

    it('streams the run on with the answers and the state', async () => {
      const goesOn = vi.fn(async () => result);
      const events = await stream(
        { pausedRun, resume: goesOn },
        { resume, state: { cart: ['shirt'] } }
      );
      expect(goesOn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          responses: { i1: 'M' },
          state: { cart: ['shirt'] },
          stream: true,
        })
      );
      expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    });

    it.each([
      [
        'no run waits in the thread',
        undefined,
        resume,
        { type: EventType.RUN_ERROR, code: 'NOT_FOUND' },
      ],
      [
        'the run waits on another interrupt',
        pausedRun,
        [{ interruptId: 'other', status: 'resolved' }],
        { type: EventType.RUN_ERROR, code: 'INVALID_INPUT' },
      ],
      [
        'a question is cancelled',
        pausedRun,
        [{ interruptId: 'i1', status: 'cancelled' }],
        { type: EventType.RUN_FINISHED, outcome: { type: 'cancelled' } },
      ],
    ])('does not go on when %s', async (name, paused, entries, last) => {
      const goesOn = vi.fn(async () => result);
      const cancelPause = vi.fn(async () => true);
      const events = await stream(
        { resume: goesOn, cancelPause, ...(paused && { pausedRun: paused }) },
        { resume: entries }
      );
      expect(events.at(-1)).toMatchObject(last);
      expect(goesOn).not.toHaveBeenCalled();
      expect(cancelPause).toHaveBeenCalledTimes(name.endsWith('cancelled') ? 1 : 0);
    });
  });

  it.each([
    ['leaves out a run delegated in the background', { background: true }, {}, 0],
    ['streams it when asked to', { background: true }, { backgroundSubagents: true }, 1],
    ['streams a delegated run the run waits for', { background: false }, {}, 1],
  ])('%s', async (_name, { background }, options, started) => {
    const delegated: DelegatedRunStart = {
      agent: 'helper',
      parentToolCallId: 'c1',
      parentRunId: 'run_1',
      background,
      depth: 1,
      taskId: 'task-1',
    };
    const events = await stream(
      {
        run: async ({ onToolCall, onDelegatedRun }) => {
          onToolCall({ id: 'c1', name: 'delegate', arguments: {} });
          onDelegatedRun?.(delegated)?.onToken?.('from the helper');
          return result;
        },
      },
      {},
      options
    );
    const subagents = events.filter((event) => event.type === EventType.SUBAGENT_STARTED);
    expect(subagents).toHaveLength(started);
    expect(JSON.stringify(events).includes('from the helper')).toBe(started === 1);
    if (started)
      expect(subagents[0]).toMatchObject({
        name: 'helper',
        parentToolCallId: 'c1',
        metadata: { cogitator: { background, depth: 1, taskId: 'task-1' } },
      });
  });
});
