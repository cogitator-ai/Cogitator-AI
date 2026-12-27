import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RealtimeSpeech,
  realtimeSpeechUrl,
  splitSpeechText,
  wavHeader,
  type ToolContext,
} from '@cogitator-ai/types';
import { createGenerateSpeechTool } from '../tools/audio-generate';

const sockets: FakeSocket[] = [];
let answer: (socket: FakeSocket) => void;

class FakeSocket extends EventTarget {
  readonly sent: { type: string; session?: unknown }[] = [];
  closed = false;

  constructor(
    readonly url: string,
    readonly protocols: string[]
  ) {
    super();
    sockets.push(this);
    queueMicrotask(() => this.say({ type: 'session.created' }));
  }

  send(message: string): void {
    const event = JSON.parse(message) as { type: string };
    this.sent.push(event);
    queueMicrotask(() => {
      if (event.type === 'session.update') this.say({ type: 'session.updated' });
      else answer(this);
    });
  }

  close(): void {
    this.closed = true;
  }

  say(event: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
  }
}

const PCM = Buffer.from([1, 0, 2, 0]);

const context = (signal = new AbortController().signal): ToolContext => ({
  runId: 'run',
  agentId: 'agent',
  threadId: 'thread',
  signal,
});

describe('createGenerateSpeechTool over the Realtime API', () => {
  beforeEach(() => {
    sockets.length = 0;
    answer = (socket) => {
      socket.say({ type: 'response.output_audio.delta', delta: PCM.toString('base64') });
      socket.say({ type: 'response.done', response: { status: 'completed' } });
    };
    vi.stubGlobal('WebSocket', FakeSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('returns a WAV file by default', async () => {
    const result = await createGenerateSpeechTool({ apiKey: 'key' }).execute(
      { text: 'Hello' },
      context()
    );

    expect(result).toEqual({
      audioBase64: Buffer.concat([wavHeader(24000, PCM.length), PCM]).toString('base64'),
      format: 'wav',
      voice: 'alloy',
      model: 'gpt-realtime-2.1-mini',
      textLength: 5,
    });
    const [socket] = sockets;
    expect(socket!.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    expect(socket!.protocols).toEqual(['realtime', 'openai-insecure-api-key.key']);
    expect(socket!.closed).toBe(true);
  });

  it('returns raw PCM with the voice and speed the agent chose', async () => {
    const result = await createGenerateSpeechTool({ apiKey: 'key' }).execute(
      { text: 'Hello', format: 'pcm', voice: 'marin', speed: 1.5, model: 'gpt-realtime-2.1' },
      context()
    );

    expect(result.audioBase64).toBe(PCM.toString('base64'));
    expect(sockets[0]!.url).toContain('model=gpt-realtime-2.1');
    expect(sockets[0]!.sent[0]!.session).toMatchObject({
      audio: { output: { voice: 'marin', speed: 1.5 } },
    });
  });

  it('offers the agent only what the API of the default model takes', () => {
    const { parameters } = createGenerateSpeechTool({ apiKey: 'key' });
    for (const choice of [
      { format: 'mp3' },
      { voice: 'nova' },
      { speed: 2 },
      { speed: 0.2 },
      { model: 'tts-1' },
    ]) {
      expect(parameters.safeParse({ text: 'Hello', ...choice }).success).toBe(false);
    }
    const legacy = createGenerateSpeechTool({ apiKey: 'key', defaultModel: 'tts-1' }).parameters;
    expect(legacy.safeParse({ text: 'Hello', format: 'mp3', voice: 'nova' }).success).toBe(true);
  });

  it('refuses defaults the model does not have when the tool is created', () => {
    expect(() => createGenerateSpeechTool({ defaultFormat: 'mp3' })).toThrow('returns wav or pcm');
    expect(() => createGenerateSpeechTool({ defaultVoice: 'onyx' })).toThrow('no voice "onyx"');
    for (const defaultSpeed of [0.2, 1.6]) {
      expect(() => createGenerateSpeechTool({ defaultSpeed })).toThrow('0.25 to 1.5');
    }
    for (const defaultSpeed of [0.25, 1.5]) {
      expect(() => createGenerateSpeechTool({ defaultSpeed })).not.toThrow();
    }
  });

  it('reports the error of the server', async () => {
    answer = (socket) =>
      socket.say({ type: 'error', error: { message: 'You exceeded your current quota' } });
    await expect(
      createGenerateSpeechTool({ apiKey: 'key' }).execute({ text: 'Hello' }, context())
    ).rejects.toThrow('Speech generation failed: You exceeded your current quota');
    expect(sockets[0]!.closed).toBe(true);
  });

  it('stops with the run', async () => {
    const run = new AbortController();
    answer = () => run.abort();
    await expect(
      createGenerateSpeechTool({ apiKey: 'key' }).execute({ text: 'Hello' }, context(run.signal))
    ).rejects.toThrow('Speech generation request aborted');
    expect(sockets[0]!.closed).toBe(true);
  });

  it('does not connect for a run that has ended', async () => {
    await expect(
      createGenerateSpeechTool({ apiKey: 'key' }).execute(
        { text: 'Hello' },
        context(AbortSignal.abort())
      )
    ).rejects.toThrow('Speech generation request aborted');
    expect(sockets).toEqual([]);
  });

  it.each([
    [
      'cannot be made',
      Object.assign(new Event('error'), { message: 'Unexpected server response: 401' }),
      'the connection failed: Unexpected server response: 401',
    ],
    ['fails without a reason', new Event('error'), /the connection failed$/],
    [
      'closes in the middle',
      Object.assign(new Event('close'), { code: 1011, reason: 'keepalive timeout' }),
      'the connection closed early (1011 keepalive timeout)',
    ],
  ])('fails when the connection %s', async (_what, event, message) => {
    answer = (socket) => {
      socket.say({ type: 'response.output_audio.delta', delta: PCM.toString('base64') });
      socket.dispatchEvent(event);
    };
    await expect(
      createGenerateSpeechTool({ apiKey: 'key' }).execute({ text: 'Hello' }, context())
    ).rejects.toThrow(message);
  });

  it('gives up on a server that went silent for 30 seconds, not on a slow one', async () => {
    vi.useFakeTimers();
    answer = () => undefined;
    const spoken = createGenerateSpeechTool({ apiKey: 'key' }).execute({ text: 'Hi' }, context());
    const failed = expect(spoken).rejects.toThrow('no answer for 30000 ms');
    for (let part = 0; part < 3; part++) {
      await vi.advanceTimersByTimeAsync(20_000);
      sockets[0]!.say({ type: 'response.output_audio.delta', delta: PCM.toString('base64') });
    }
    await vi.advanceTimersByTimeAsync(29_999);
    expect(sockets[0]!.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    expect(sockets[0]!.closed).toBe(true);
  });

  it('leaves no timer and no listener behind', async () => {
    vi.useFakeTimers();
    const { signal } = new AbortController();
    await createGenerateSpeechTool({ apiKey: 'key' }).execute({ text: 'Hi' }, context(signal));
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });
});

describe('realtimeSpeechUrl', () => {
  it('puts the endpoint next to the base URL, with or without a slash at its end', () => {
    for (const base of ['http://localhost:8880/v1', 'http://localhost:8880/v1/']) {
      expect(realtimeSpeechUrl('gpt-realtime-2.1', base)).toBe(
        'ws://localhost:8880/v1/realtime?model=gpt-realtime-2.1'
      );
    }
    expect(realtimeSpeechUrl('gpt-realtime-2.1')).toBe(
      'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1'
    );
  });
});

describe('RealtimeSpeech', () => {
  const receive = (event: unknown) =>
    new RealtimeSpeech({ text: 'Hello', voice: 'alloy', encoding: 'pcm16' }).receive(
      typeof event === 'string' ? event : JSON.stringify(event)
    );

  it('refuses audio that is not base64 instead of passing on what is left of it', () => {
    for (const delta of ['not base64!', 42, undefined]) {
      expect(() => receive({ type: 'response.output_audio.delta', delta })).toThrow(
        'malformed response.output_audio.delta'
      );
    }
  });

  it('refuses messages it cannot read', () => {
    expect(() => receive('{')).toThrow('not JSON');
    expect(() => receive([])).toThrow('malformed message');
    expect(() => receive({ type: 'response.done' })).toThrow('malformed response.done');
  });

  it('ignores events it has no use for, whatever they hold', () => {
    expect(receive({ type: 'rate_limits.updated', rate_limits: null })).toEqual({});
    expect(receive({ type: 'response.output_audio.delta', delta: '' })).toEqual({});
  });

  it('says why the server failed the response', () => {
    const response = {
      status: 'failed',
      status_details: { type: 'failed', error: { type: 'server_error', message: 'Overloaded' } },
    };
    expect(() => receive({ type: 'response.done', response })).toThrow('(failed): Overloaded');
    expect(() =>
      receive({ type: 'response.done', response: { status: 'cancelled', status_details: null } })
    ).toThrow('ended early (cancelled)');
  });
});

describe('splitSpeechText', () => {
  const squeezed = (text: string) => text.replace(/\s/g, '');

  it('keeps a short text whole and drops an empty one', () => {
    expect(splitSpeechText('  Hello there. How are you?  ')).toEqual(['Hello there. How are you?']);
    expect(splitSpeechText(' \n ')).toEqual([]);
  });

  it('cuts at the ends of sentences', () => {
    expect(splitSpeechText('One two. Three four. Five six.', 22)).toEqual([
      'One two. Three four.',
      'Five six.',
    ]);
  });

  it('cuts a sentence too long for a piece between its words', () => {
    const pieces = splitSpeechText('alpha beta gamma delta', 12);
    expect(pieces).toEqual(['alpha beta', 'gamma delta']);
  });

  it('loses nothing of a text without spaces, and counts its bytes', () => {
    for (const text of ['語'.repeat(50), 'x'.repeat(50), '👩‍👩‍👧'.repeat(10)]) {
      const pieces = splitSpeechText(text, 30);
      expect(squeezed(pieces.join(''))).toBe(text);
      expect(pieces.every((piece) => Buffer.byteLength(piece) <= 30)).toBe(true);
    }
  });
});
