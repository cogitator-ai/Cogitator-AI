import { describe, it, expect, vi, afterEach } from 'vitest';
import type { RealtimeSessionConfig, RealtimeTool } from '../../types';
import { until } from '../helpers';
import { FakeWebSocket } from './fake-ws';

vi.mock('ws', async () => (await import('./fake-ws')).fakeWsModule);

import { OpenAIRealtimeAdapter } from '../../realtime/openai-realtime';

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function callsDone(calls: Array<[name: string, callId: string, args: string]>, status?: string) {
  return {
    type: 'response.done',
    response: {
      status: status ?? 'completed',
      output: [
        { type: 'message', content: [] },
        ...calls.map(([name, call_id, args]) => ({
          type: 'function_call',
          name,
          call_id,
          arguments: args,
        })),
      ],
    },
  };
}

function toolOf(name: string, execute: RealtimeTool['execute'], maxResultLength?: number) {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: {} },
    execute,
    ...(maxResultLength !== undefined && { maxResultLength }),
  } satisfies RealtimeTool;
}

describe('OpenAIRealtimeAdapter', () => {
  let adapter: OpenAIRealtimeAdapter;

  afterEach(() => {
    adapter?.close();
    vi.useRealTimers();
  });

  async function connect(config: Partial<RealtimeSessionConfig> = {}) {
    adapter = new OpenAIRealtimeAdapter({ provider: 'openai', apiKey: 'test-key-123', ...config });
    const connecting = adapter.connect();
    const ws = FakeWebSocket.last;
    ws.accept();
    await connecting;
    const [setup] = ws.sent();
    const log: unknown[] = [];
    adapter.on('audio', (chunk) => log.push(['audio', chunk.toString()]));
    adapter.on('transcript', (text, role) => log.push([role, text]));
    adapter.on('speech_start', () => log.push('speech_start'));
    adapter.on('turn_end', () => log.push('turn_end'));
    adapter.on('tool_call', (name, args) => log.push(['tool_call', name, args]));
    adapter.on('error', (error) => log.push(['error', error.message]));
    return { ws, setup: setup!, log };
  }

  describe('session setup', () => {
    it('opens the model of the config with the key in a header and describes the session', async () => {
      const { ws, setup } = await connect({
        model: 'a&b=c',
        instructions: 'You are a helpful assistant',
        voice: 'alloy',
        tools: [toolOf('get_weather', async () => null)],
      });
      expect(ws.url).toBe('wss://api.openai.com/v1/realtime?model=a%26b%3Dc');
      expect(ws.options).toEqual({ headers: { Authorization: 'Bearer test-key-123' } });
      expect(setup).toEqual({
        type: 'session.update',
        session: {
          type: 'realtime',
          instructions: 'You are a helpful assistant',
          output_modalities: ['audio'],
          audio: {
            input: {
              format: { type: 'audio/pcm', rate: 24000 },
              transcription: { model: 'gpt-live-transcribe' },
              turn_detection: { type: 'server_vad' },
            },
            output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'alloy' },
          },
          tools: [
            {
              type: 'function',
              name: 'get_weather',
              description: 'get_weather tool',
              parameters: { type: 'object', properties: {} },
            },
          ],
          tool_choice: 'auto',
        },
      });
    });

    it('defaults the model and voice, and leaves out what is not configured', async () => {
      const { ws, setup } = await connect({ tools: [] });
      expect(ws.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
      expect(setup).toMatchObject({ session: { audio: { output: { voice: 'marin' } } } });
      expect(Object.keys(setup.session as object)).toEqual(['type', 'output_modalities', 'audio']);
    });

    it('speaks G.711 μ-law in both directions with audioFormat pcmu', async () => {
      const { setup } = await connect({ audioFormat: 'pcmu' });
      const format = { type: 'audio/pcmu' };
      expect(setup).toMatchObject({
        session: { audio: { input: { format }, output: { format } } },
      });
    });

    it.each([0, -1, 2.5, Number.NaN])('refuses a tool with maxResultLength %s', (limit) => {
      const tools = [toolOf('t', async () => null, limit)];
      expect(() => new OpenAIRealtimeAdapter({ provider: 'openai', apiKey: 'k', tools })).toThrow(
        /maxResultLength of realtime tool "t" must be a positive integer/
      );
    });
  });

  it('appends pushed audio to the input buffer as base64', async () => {
    const { ws } = await connect();
    adapter.pushAudio(Buffer.from([1, 2, 3, 4]));
    expect(ws.sent()).toEqual([{ type: 'input_audio_buffer.append', audio: 'AQIDBA==' }]);
  });

  it('emits what the server says', async () => {
    const { ws, log } = await connect();
    ws.receive({ type: 'input_audio_buffer.speech_started' });
    ws.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'What is the weather?',
    });
    ws.receive({
      type: 'response.output_audio.delta',
      delta: Buffer.from('hello-audio').toString('base64'),
    });
    ws.receive({ type: 'response.output_audio_transcript.done', transcript: 'It is sunny.' });
    ws.receive({ type: 'response.done', response: { status: 'completed', output: [] } });
    ws.receive({ type: 'error', error: { message: 'Something went wrong', code: 'server_error' } });
    expect(log).toEqual([
      'speech_start',
      ['user', 'What is the weather?'],
      ['audio', 'hello-audio'],
      ['assistant', 'It is sunny.'],
      'turn_end',
      ['error', 'Something went wrong'],
    ]);
  });

  it('survives events without the fields it needs', async () => {
    const { ws, log } = await connect();
    ws.receive(null);
    ws.receive([]);
    ws.receive({ type: 'response.output_audio.delta' });
    ws.receive({ type: 'conversation.item.input_audio_transcription.completed' });
    ws.receive({ type: 'response.output_audio_transcript.done' });
    ws.receive({ type: 'error' });
    ws.receive({ type: 'response.done' });
    expect(log).toEqual([
      ['error', 'Malformed response.output_audio.delta: missing or invalid delta'],
      ['error', 'Unknown server error'],
      'turn_end',
    ]);
  });

  describe('tool calls', () => {
    const outputs = (messages: Array<Record<string, unknown>>) =>
      messages
        .map((message) => message.item as { call_id: string; output: string } | undefined)
        .filter((item) => item?.output !== undefined)
        .map((item) => [item!.call_id, item!.output]);

    async function answerOf(ws: FakeWebSocket, ...calls: Parameters<typeof callsDone>) {
      const messages: Array<Record<string, unknown>> = [];
      ws.receive(callsDone(...calls));
      await until(() => {
        messages.push(...ws.sent());
        expect(messages.at(-1)).toEqual({ type: 'response.create' });
      });
      return messages;
    }

    it('answers every call of a response, then asks for one new response', async () => {
      const { ws, log } = await connect({
        tools: [
          toolOf('echo', async (args) => args),
          toolOf('noop', async () => undefined),
          toolOf('odd', async () => () => 'a function'),
          toolOf('boom', async () => Promise.reject(new Error('Tool exploded'))),
        ],
      });
      const messages = await answerOf(ws, [
        ['echo', 'c1', '{"n":1}'],
        ['unknown_tool', 'c2', '{}'],
        ['echo', 'c3', 'not json'],
        ['noop', 'c4', ''],
        ['odd', 'c5', '{}'],
        ['boom', 'c6', '{}'],
      ]);

      expect(messages[0]).toEqual({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: 'c1', output: '{"n":1}' },
      });
      expect(outputs(messages)).toEqual([
        ['c1', '{"n":1}'],
        ['c2', '{"error":"Unknown tool: unknown_tool"}'],
        ['c3', '{"error":"Invalid JSON arguments for tool echo"}'],
        ['c4', 'null'],
        ['c5', 'null'],
        ['c6', '{"error":"Tool exploded"}'],
      ]);
      expect(messages).toHaveLength(7);
      expect(log[0]).toEqual(['tool_call', 'echo', { n: 1 }]);
      expect(log).not.toContain('turn_end');
    });

    it('does not run the calls of a cancelled response, and ends the turn', async () => {
      const execute = vi.fn();
      const { ws, log } = await connect({ tools: [toolOf('x', execute)] });
      ws.receive(callsDone([['x', 'c', '{}']], 'cancelled'));
      expect(execute).not.toHaveBeenCalled();
      expect(log).toEqual(['turn_end']);
    });

    it("cuts long results and long errors to the tool's maxResultLength", async () => {
      const { ws } = await connect({
        tools: [
          toolOf('dump', async () => 'x'.repeat(5000), 100),
          toolOf('boom', async () => Promise.reject(new Error('e'.repeat(5000))), 100),
        ],
      });
      const messages = await answerOf(ws, [
        ['dump', 'c1', '{}'],
        ['boom', 'c2', '{}'],
      ]);
      for (const [, output] of outputs(messages)) {
        expect(output!.length).toBeLessThan(250);
        expect(output).toContain('characters of this tool result were left out');
      }
    });

    describe('with a result made of parts', () => {
      const parts = async () => ({
        type: 'tool-content',
        content: [
          { type: 'text', text: 'Screenshot of example.com' },
          { type: 'json', value: { width: 1 } },
          { type: 'image', data: PNG, mediaType: 'image/png' },
          { type: 'image', data: 'PHN2Zz4=', mediaType: 'image/svg+xml' },
        ],
      });
      const text =
        'Screenshot of example.com\n{"width":1}\n[image/png image, 70 B]\n[image/svg+xml image, 5 B]';

      it('answers with the text of the parts, the images described', async () => {
        const { ws } = await connect({ tools: [toolOf('shot', parts)] });
        const messages = await answerOf(ws, [['shot', 'c', '{}']]);
        expect(outputs(messages)).toEqual([['c', text]]);
        expect(messages).toHaveLength(2);
      });

      it('sends the images a model takes as input_image parts with toolImages', async () => {
        const { ws } = await connect({
          tools: [toolOf('shot', parts), toolOf('plain', async () => 1)],
          toolImages: true,
        });
        const messages = await answerOf(ws, [
          ['shot', 'c1', '{}'],
          ['plain', 'c2', '{}'],
        ]);
        expect(outputs(messages)).toEqual([
          ['c1', text],
          ['c2', '1'],
        ]);
        expect(messages.slice(2, -1)).toEqual([
          {
            type: 'conversation.item.create',
            item: {
              type: 'message',
              role: 'user',
              content: [
                { type: 'input_text', text: 'Images returned by the shot tool:' },
                { type: 'input_image', image_url: `data:image/png;base64,${PNG}` },
              ],
            },
          },
        ]);
      });
    });
  });

  describe('truncate()', () => {
    const delta = (itemId: string, bytes: number, contentIndex = 0) => ({
      type: 'response.output_audio.delta',
      item_id: itemId,
      content_index: contentIndex,
      delta: Buffer.alloc(bytes).toString('base64'),
    });
    const truncations = (ws: FakeWebSocket) =>
      ws.sent().map((event) => {
        expect(event.type).toBe('conversation.item.truncate');
        return [event.item_id, event.content_index, event.audio_end_ms];
      });

    it('truncates the item being played where the listener stopped hearing it, once', async () => {
      const { ws } = await connect({ audioFormat: 'pcmu' });
      ws.receive(delta('item_1', 1600, 1));
      ws.receive(delta('item_1', 1600, 1));
      adapter.truncate(150.7);
      adapter.truncate(100);
      expect(truncations(ws)).toEqual([['item_1', 1, 150]]);
    });

    it('places items on the timeline of all the audio, and cuts the later ones at 0', async () => {
      const { ws } = await connect();
      ws.receive(delta('heard', 48 * 400));
      ws.receive(delta('playing', 48 * 100));
      ws.receive(delta('waiting', 48 * 100));
      adapter.truncate(450);
      expect(truncations(ws)).toEqual([
        ['playing', 0, 50],
        ['waiting', 0, 0],
      ]);
    });

    it('drops audio of a truncated item that still arrives, off the timeline too', async () => {
      const { ws, log } = await connect({ audioFormat: 'pcmu' });
      ws.receive(delta('item_a', 1600));
      adapter.truncate(100);
      ws.receive(delta('item_a', 1600));
      ws.receive(delta('item_c', 800));
      expect(log.map((entry) => (entry as string[])[1]!.length)).toEqual([1600, 800]);
      adapter.truncate(250);
      expect(truncations(ws)).toEqual([
        ['item_a', 0, 100],
        ['item_c', 0, 50],
      ]);
    });

    it('cuts the item of an active response at its end, dropping what still arrives', async () => {
      const { ws, log } = await connect({ audioFormat: 'pcmu' });
      ws.receive({ type: 'response.created' });
      ws.receive(delta('item_a', 800));
      adapter.truncate(5_000);
      ws.receive(delta('item_a', 800));
      expect(truncations(ws)).toEqual([['item_a', 0, 100]]);
      expect(log).toHaveLength(1);
    });

    it('leaves an item that was heard to its end', async () => {
      const { ws } = await connect({ audioFormat: 'pcmu' });
      ws.receive(delta('item_1', 800));
      adapter.truncate(100);
      adapter.truncate(5_000);
      expect(ws.sent()).toEqual([]);
    });
  });

  it('tells why a response failed, and ends the turn', async () => {
    const { ws, log } = await connect();
    const failed = (status_details?: unknown) =>
      ws.receive({ type: 'response.done', response: { status: 'failed', status_details } });
    failed({ error: { code: 'insufficient_quota', message: 'You exceeded your quota' } });
    failed({ error: { code: 'server_error' } });
    failed();
    expect(log).toEqual([
      ['error', 'The response failed: You exceeded your quota'],
      'turn_end',
      ['error', 'The response failed: server_error'],
      'turn_end',
      ['error', 'The response failed'],
      'turn_end',
    ]);
  });

  describe('one response at a time', () => {
    it('gives the output of a tool before the response a text asked for, and asks once', async () => {
      const { ws } = await connect({ tools: [toolOf('look', async () => 'done')] });
      ws.receive({ type: 'response.created' });
      adapter.sendText('and hurry');
      ws.receive(callsDone([['look', 'c1', '{}']]));
      const sent: unknown[] = [];
      await until(() => {
        sent.push(...ws.sent().map(({ type, item }) => (item as { type: string })?.type ?? type));
        expect(sent).toContain('function_call_output');
      });
      expect(sent).toEqual(['message', 'function_call_output', 'response.create']);
    });

    it('waits with the answer to a tool for a response that began meanwhile', async () => {
      let finish!: (value: string) => void;
      const execute = () => new Promise<string>((resolve) => (finish = resolve));
      const { ws } = await connect({ tools: [toolOf('slow', execute)] });
      ws.receive(callsDone([['slow', 'c1', '{}']]));
      ws.receive({ type: 'response.created' });
      finish('done');
      const types: unknown[] = [];
      await until(() => {
        types.push(...ws.sent().map(({ type }) => type));
        expect(types).toEqual(['conversation.item.create']);
      });
      ws.receive({ type: 'response.done', response: { status: 'completed', output: [] } });
      expect(ws.sent()).toEqual([{ type: 'response.create' }]);
    });

    const types = (ws: FakeWebSocket) => ws.sent().map((event) => event.type);

    it('sends text as a user message and asks for a response', async () => {
      const { ws } = await connect();
      adapter.sendText('Hello there');
      expect(ws.sent()).toEqual([
        {
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Hello there' }],
          },
        },
        { type: 'response.create' },
      ]);
    });

    it('cancels only a response that is active', async () => {
      const { ws } = await connect();
      adapter.interrupt();
      ws.receive({ type: 'response.created' });
      ws.receive({ type: 'response.done', response: { status: 'completed', output: [] } });
      adapter.interrupt();
      expect(ws.sent()).toEqual([]);
      ws.receive({ type: 'response.created' });
      adapter.interrupt();
      expect(ws.sent()).toEqual([{ type: 'response.cancel' }]);
    });

    it('creates one new response for texts sent during another, once that ended', async () => {
      const { ws } = await connect();
      ws.receive({ type: 'response.created' });
      adapter.sendText('new question');
      adapter.sendText('and one more');
      expect(types(ws)).toEqual(['conversation.item.create', 'conversation.item.create']);
      ws.receive({ type: 'response.done', response: { status: 'cancelled' } });
      ws.receive({ type: 'response.done', response: { status: 'cancelled' } });
      expect(types(ws)).toEqual(['response.create']);
    });

    it('creates it anyway after 3 s, unless the session was closed', async () => {
      const { ws } = await connect();
      vi.useFakeTimers();
      ws.receive({ type: 'response.created' });
      adapter.sendText('new question');
      vi.advanceTimersByTime(2_999);
      expect(types(ws)).toEqual(['conversation.item.create']);
      vi.advanceTimersByTime(1);
      expect(types(ws)).toEqual(['response.create']);

      adapter.sendText('another');
      adapter.close();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
