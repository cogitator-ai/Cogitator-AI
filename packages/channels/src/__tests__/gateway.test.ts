import { afterEach, describe, it, expect, vi } from 'vitest';
import { InMemoryAdapter } from '@cogitator-ai/memory';
import type {
  Channel,
  ChannelMessage,
  GatewayMiddleware,
  HookName,
  RunOptions,
} from '@cogitator-ai/types';
import { Gateway, MAX_TRACKED_THREADS } from '../gateway';
import type { GatewayFullConfig } from '../gateway';
import { createHookRegistry } from '../hooks';

type Run = (agent: unknown, options: RunOptions) => Promise<{ output: string }>;

function createChannel(type = 'test') {
  let handler: ((msg: ChannelMessage) => Promise<void>) | null = null;
  const channel = {
    type,
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    onMessage: vi.fn((h: (msg: ChannelMessage) => Promise<void>) => {
      handler = h;
    }),
    sendText: vi.fn().mockResolvedValue('sent'),
    editText: vi.fn().mockResolvedValue(undefined),
    sendFile: vi.fn().mockResolvedValue(undefined),
    sendTyping: vi.fn().mockResolvedValue(undefined),
    setReaction: vi.fn().mockResolvedValue(undefined),
    trigger: (msg: ChannelMessage) => handler?.(msg) ?? Promise.resolve(),
  };
  return channel satisfies Channel & { trigger: unknown };
}

function message(overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    id: 'm1',
    channelType: 'test',
    channelId: 'c1',
    userId: 'u1',
    text: 'hi',
    raw: {},
    ...overrides,
  };
}

const agent = {
  id: 'a1',
  name: 'bot',
  model: 'ollama/test',
  instructions: '',
  tools: [],
  config: { name: 'bot', model: 'ollama/test', instructions: '' },
} as never;

const echo: Run = async (_agent, options) => ({ output: `re: ${String(options.input)}` });

describe('Gateway', () => {
  let gateway: Gateway;

  afterEach(async () => {
    vi.useRealTimers();
    await gateway.stop();
  });

  async function serve(config: Partial<GatewayFullConfig> = {}, answer: Run = echo) {
    const channel = (config.channels?.[0] ?? createChannel()) as ReturnType<typeof createChannel>;
    const run = vi.fn(answer);
    const onError = vi.fn();
    gateway = new Gateway({
      agent,
      channels: [channel],
      cogitator: { run, resolveModel: () => 'ollama/test' } as never,
      onError,
      ...config,
    });
    await gateway.start();
    const say = async (overrides: Partial<ChannelMessage> = {}) => {
      await channel.trigger(message(overrides));
      await gateway.idle();
    };
    const sent = () => channel.sendText.mock.calls.map((call) => String(call[1]));
    return { channel, run, onError, say, sent };
  }

  it('runs the agent on a message and replies to it', async () => {
    const { channel, run, say } = await serve({
      brief: (msg) => `It is late for ${msg.userId}`,
      runTimeout: 5000,
    });
    await say();

    expect(channel.sendTyping).toHaveBeenCalledWith('c1');
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      agent,
      expect.objectContaining({
        input: 'hi',
        brief: 'It is late for u1',
        threadId: 'test:c1:u1',
        userId: 'u1',
        channelType: 'test',
        channelId: 'c1',
        timeout: 5000,
        useMemory: false,
      })
    );
    expect(channel.sendText.mock.calls).toEqual([
      ['c1', 're: hi', { replyTo: 'm1', format: 'markdown' }],
    ]);
  });

  it('shares a thread named by threadKey between the members of a group', async () => {
    const { run, say } = await serve({
      session: { threadKey: (msg) => `group:${msg.channelId}` },
    });
    await say({ userId: 'u1' });
    await say({ userId: 'u2' });

    expect(run.mock.calls.map(([, options]) => options)).toEqual([
      expect.objectContaining({ threadId: 'group:c1', userId: 'u1', threadAccess: 'shared' }),
      expect.objectContaining({ threadId: 'group:c1', userId: 'u2', threadAccess: 'shared' }),
    ]);
  });

  it('runs the agent a factory makes for the user', async () => {
    const forUser = { ...(agent as object), name: 'for Ann' };
    const factory = vi.fn(async () => forUser as never);
    const { run, say } = await serve({ agent: factory });
    await say({ userName: 'Ann' });
    expect(factory).toHaveBeenCalledWith({ id: 'u1', channelType: 'test', name: 'Ann' });
    expect(run.mock.calls[0]?.[0]).toBe(forUser);
  });

  it('passes a message through its middleware in order, and drops it where one stops', async () => {
    const seen: unknown[] = [];
    const first: GatewayMiddleware = {
      name: 'first',
      async handle(msg, ctx, next) {
        ctx.set('seen by', 'first');
        seen.push(`in: ${msg.text}`);
        await next();
        seen.push(`out: ${msg.text}`);
      },
    };
    const second: GatewayMiddleware = {
      name: 'second',
      async handle(msg, ctx, next) {
        seen.push([ctx.threadId, ctx.user.id, ctx.get('seen by')]);
        if (msg.text !== 'spam') await next();
      },
    };
    const hooks = createHookRegistry();
    const received = vi.fn();
    hooks.on('message:received', received);
    const { sent, say } = await serve({ middleware: [first, second], hooks });
    await say({ text: 'spam' });
    await say({ text: 'hi' });

    const context = ['test:c1:u1', 'u1', 'first'];
    expect(seen).toEqual(['in: spam', context, 'out: spam', 'in: hi', context, 'out: hi']);
    expect(sent()).toEqual(['re: hi']);
    expect(received).toHaveBeenCalledTimes(1);
    expect(gateway.stats.messagesToday).toBe(1);
  });

  it('tells its hooks what happens to a message, also when the run fails', async () => {
    const hooks = createHookRegistry();
    const seen: string[] = [];
    const names: HookName[] = [
      'message:received',
      'agent:before_run',
      'agent:after_run',
      'agent:error',
      'message:sending',
      'message:sent',
      'stream:started',
      'stream:finished',
    ];
    for (const name of names) hooks.on(name, () => void seen.push(name));
    const { say } = await serve({ hooks }, async (_agent, { input }) => {
      if (input === 'fail') throw new Error('LLM down');
      return { output: 'ok' };
    });
    await say();
    expect(seen.splice(0)).toEqual([
      'message:received',
      'agent:before_run',
      'agent:after_run',
      'message:sending',
      'message:sent',
    ]);
    await say({ text: 'fail' });
    expect(seen).toEqual(['message:received', 'agent:before_run', 'agent:error']);
  });

  it('reports a failed run and a failed send, and answers the next message', async () => {
    const { channel, onError, say, sent } = await serve({}, async (_agent, { input }) => {
      if (input === 'fail') throw new Error('LLM down');
      return { output: `re: ${String(input)}` };
    });
    await say({ id: 'm1', text: 'fail' });
    channel.sendText.mockRejectedValueOnce(new Error('blocked'));
    await say({ id: 'm2', text: 'unsent' });
    await say({ id: 'm3', text: 'next' });

    expect(onError.mock.calls.map(([error, msg]) => [error.message, msg.id])).toEqual([
      ['LLM down', 'm1'],
      ['blocked', 'm2'],
    ]);
    expect(sent()).toEqual(['re: unsent', 're: next']);
  });

  it('splits a long answer at the limit of the platform, quoting the message once', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `line ${i} of a long answer`);
    const channel = createChannel('discord');
    const { say, sent } = await serve({ channels: [channel] }, async () => ({
      output: lines.join('\n'),
    }));
    await say({ channelType: 'discord' });

    expect(sent().length).toBeGreaterThan(3);
    for (const text of sent()) expect(text.length).toBeLessThanOrEqual(2000);
    expect(sent().join('\n').split('\n')).toEqual(lines);
    expect(channel.sendText.mock.calls.map((call) => call[2].replyTo)).toEqual([
      'm1',
      ...sent()
        .slice(1)
        .map(() => undefined),
    ]);
  });

  it('sends nothing for an empty answer, and no reply to a scheduled message', async () => {
    const { channel, say } = await serve({}, async (_agent, { input }) => ({
      output: input === 'quiet' ? '' : 'reminder',
    }));
    await say({ text: 'quiet' });
    await say({ raw: { scheduled: true } });
    expect(channel.sendText.mock.calls).toEqual([['c1', 'reminder', { format: 'markdown' }]]);
  });

  it('adds what the media processor found to the message', async () => {
    const process = vi.fn().mockResolvedValue({
      images: [{ data: 'AQ==', mimeType: 'image/png' }],
      transcribedText: 'said aloud',
      systemNotes: ['[note]'],
    });
    const { run, say } = await serve({ mediaProcessor: { process } as never });
    const attachments = [{ type: 'audio', mimeType: 'audio/ogg' } as const];
    await say({ text: 'typed', attachments });
    await say({ text: '', attachments });
    process.mockResolvedValueOnce({ images: [], transcribedText: null, systemNotes: [] });
    await say({ text: '', attachments });

    expect(process).toHaveBeenCalledWith(attachments, 'ollama/test');
    expect(run.mock.calls.map(([, options]) => [options.input, options.images?.length])).toEqual([
      ['said aloud\ntyped\n[note]', 1],
      ['said aloud\n[note]', 1],
      ['[empty message]', undefined],
    ]);
  });

  it('puts the envelope with the time since the last message of the thread on it', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-02-28T20:15:00Z'), toFake: ['Date'] });
    const { run, say } = await serve({ envelope: { enabled: true, timezone: 'UTC' } });
    await say({ userName: 'Ann' });
    vi.setSystemTime(Date.now() + 120_000);
    await say({ userName: 'Ann' });
    expect(run.mock.calls.map(([, options]) => options.input)).toEqual([
      '[Feb 28, 20:15 | test | Ann] hi',
      '[Feb 28, 20:17 | test | Ann | +2m] hi',
    ]);
  });

  it('shows that it types until the answer is there, though typing fails', async () => {
    vi.useFakeTimers();
    const { channel, sent } = await serve({}, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20_000));
      return { output: 'done' };
    });
    channel.sendTyping.mockRejectedValue(new Error('no'));
    await channel.trigger(message({ topicId: '7' }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent()).toEqual(['done']);
    const typed = channel.sendTyping.mock.calls.length;
    expect(typed).toBeGreaterThan(3);
    expect(channel.sendTyping).toHaveBeenLastCalledWith('c1', { topicId: '7' });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(channel.sendTyping).toHaveBeenCalledTimes(typed);
  });

  it('shows the phases of a run as reactions', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { channel, say } = await serve(
      { reactions: { enabled: true, debounceMs: 0 } },
      async (_agent, options) => {
        options.onToolCall?.({ id: 't', name: 'calc', arguments: {} });
        await held;
        if (options.input === 'fail') throw new Error('LLM down');
        return { output: 'ok' };
      }
    );
    const emojis = () => channel.setReaction.mock.calls.map((call) => String(call[2]));
    const answered = say();
    await vi.waitFor(() => expect(emojis()).toContain('\u{1F525}'));
    release();
    await answered;
    expect(emojis().at(-1)).toBe('\u{1F44D}');
    await say({ text: 'fail' });
    expect(emojis().at(-1)).toBe('\u{1F631}');
  });

  it('counts sessions, and the messages of the day', async () => {
    vi.useFakeTimers({ now: new Date(2026, 1, 28, 23, 59), toFake: ['Date'] });
    const { say } = await serve();
    expect(gateway.stats).toMatchObject({ messagesToday: 0, connectedChannels: ['test'] });
    await say({ userName: 'Ann' });
    vi.setSystemTime(Date.now() + 1000);
    await say({ userId: 'u2' });
    vi.setSystemTime(Date.now() + 1000);
    await say();

    expect(gateway.stats).toMatchObject({
      uptime: 2000,
      totalSessions: 2,
      activeSessions: 0,
      messagesToday: 3,
    });
    expect(gateway.getSessions()).toEqual([
      expect.objectContaining({
        threadId: 'test:c1:u1',
        userName: 'Ann',
        messageCount: 2,
        active: false,
      }),
      expect.objectContaining({ threadId: 'test:c1:u2', messageCount: 1 }),
    ]);
    vi.setSystemTime(new Date(2026, 2, 1));
    expect(gateway.stats.messagesToday).toBe(0);
    await say();
    expect(gateway.stats.messagesToday).toBe(1);
  });

  it('creates one session per user and keeps answering when it cannot be written', async () => {
    const memory = new InMemoryAdapter();
    const hooks = createHookRegistry();
    const created = vi.fn();
    hooks.on('session:created', created);
    const { onError, run, say, sent } = await serve({ memory, hooks });
    await say();
    await say({ id: 'm2' });
    expect(created).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[1].useMemory).toBe(true);

    vi.spyOn(memory, 'updateThread').mockResolvedValueOnce({ success: false, error: 'disk full' });
    await say({ id: 'm3', channelId: 'c2' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(sent()).toHaveLength(3);
  });

  it('starts once, and stops the others when a channel fails to start', async () => {
    const good = createChannel('good');
    const bad = createChannel('bad');
    bad.start.mockRejectedValueOnce('bad token');
    gateway = new Gateway({ agent, channels: [good, bad], cogitator: { run: vi.fn() } as never });
    await expect(gateway.start()).rejects.toThrow('bad token');
    expect(good.stop).toHaveBeenCalledTimes(1);
    expect(gateway.stats.uptime).toBe(0);

    await gateway.start();
    await gateway.start();
    expect(good.start).toHaveBeenCalledTimes(2);
    await gateway.stop();
    await gateway.stop();
    expect(good.stop).toHaveBeenCalledTimes(2);
  });

  describe('streaming', () => {
    const stream = { flushInterval: 10_000, minChunkSize: 1 };
    const tokens =
      (...parts: string[]): Run =>
      async (_agent, options) => {
        for (const part of parts) options.onToken?.(part);
        return { output: parts.join('') || 'without tokens' };
      };

    it('sends the whole answer in the markup of the platform', async () => {
      const channel = createChannel('telegram');
      const { say, sent } = await serve(
        { channels: [channel], stream },
        tokens('# Ti', 'tle\n**bo', 'ld**')
      );
      await say({ channelType: 'telegram' });
      expect(sent()).toEqual(['*Title*\n*bold*']);
    });

    it('sends the answer of a run that streamed nothing', async () => {
      const { channel, say } = await serve({ stream }, tokens());
      await say();
      expect(channel.sendText.mock.calls).toEqual([
        ['c1', 'without tokens', expect.objectContaining({ replyTo: 'm1' })],
      ]);
    });

    it('sends a finished answer once to a channel that cannot edit', async () => {
      const channel = { ...createChannel(), editable: false };
      const { run, say, sent } = await serve({ channels: [channel], stream });
      await say();
      expect(run.mock.calls[0]?.[1].stream).toBeUndefined();
      expect(sent()).toEqual(['re: hi']);
      expect(channel.editText).not.toHaveBeenCalled();
    });

    it('reports a run that fails and sends nothing after it', async () => {
      const hooks = createHookRegistry();
      const failed = vi.fn();
      hooks.on('agent:error', failed);
      const { onError, say, sent } = await serve({ stream, hooks }, async (_agent, options) => {
        options.onToken?.('half an ans');
        throw new Error('LLM down');
      });
      await say();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(sent()).toEqual([]);
    });
  });

  it('queues the messages debounce lets through, so a thread runs one at a time', async () => {
    vi.useFakeTimers();
    const started: string[] = [];
    const { channel, sent } = await serve(
      { debounce: { enabled: true, delayMs: 5 } },
      async (_agent, { input }) => {
        started.push(String(input));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { output: `re: ${String(input)}` };
      }
    );
    await channel.trigger(message({ text: 'a' }));
    await channel.trigger(message({ text: 'b' }));
    await vi.advanceTimersByTimeAsync(5);
    await channel.trigger(message({ text: 'c' }));
    await vi.advanceTimersByTimeAsync(50);
    expect(started).toEqual(['a\nb']);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toEqual(['re: a\nb', 're: c']);
  });

  it.each([
    ['', {}],
    [', streaming', { stream: { flushInterval: 10_000, minChunkSize: 1 } }],
  ])('drops the answer of an interrupted run that finishes anyway%s', async (_name, stream) => {
    const finish = new Map<unknown, () => void>();
    const { channel, run, sent } = await serve(
      { queueMode: 'interrupt', ...stream },
      (_agent, { input, onToken }) =>
        new Promise((resolve) => {
          finish.set(input, () => {
            onToken?.(`re: ${String(input)}`);
            resolve({ output: `re: ${String(input)}` });
          });
        })
    );
    await channel.trigger(message({ text: 'first' }));
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await channel.trigger(message({ id: 'm2', text: 'second' }));
    finish.get('first')?.();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    finish.get('second')?.();
    await gateway.idle();
    expect(sent()).toEqual(['re: second']);
  });

  it('answers only the latest message in interrupt mode, reporting no error', async () => {
    const { channel, onError, run, sent } = await serve(
      { queueMode: 'interrupt' },
      (_agent, { input, signal }) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
          if (input === 'second') resolve({ output: 're: second' });
        })
    );
    await channel.trigger(message({ text: 'first' }));
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await channel.trigger(message({ id: 'm2', text: 'second' }));
    await gateway.idle();
    expect(sent()).toEqual(['re: second']);
    expect(onError).not.toHaveBeenCalled();
  });

  it('answers each message on the channel it came from', async () => {
    const [first, second] = [createChannel('first'), createChannel('second')];
    await serve({ channels: [first, second] });
    await second.trigger(message({ channelType: 'second' }));
    await gateway.idle();
    expect(first.sendText).not.toHaveBeenCalled();
    expect(second.sendText).toHaveBeenCalledTimes(1);
  });

  it('remembers only the most recent threads', async () => {
    await serve({ queueMode: 'parallel' });
    for (let i = 0; i <= MAX_TRACKED_THREADS; i++) {
      await gateway.injectMessage(message({ userId: `u${i}` }));
      if (i === 1) await gateway.injectMessage(message({ userId: 'u0' }));
    }
    const users = gateway.getSessions().map((session) => session.userId);
    expect(users).toHaveLength(MAX_TRACKED_THREADS);
    expect(users).toContain('u0');
    expect(users).not.toContain('u1');
  });

  it('ignores a message for a channel it does not run', async () => {
    const { run } = await serve();
    await gateway.injectMessage(message({ channelType: 'other' }));
    expect(run).not.toHaveBeenCalled();
  });
});
