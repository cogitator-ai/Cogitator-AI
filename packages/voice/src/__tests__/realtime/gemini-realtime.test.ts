import { describe, it, expect, vi, afterEach } from 'vitest';
import type { RealtimeSessionConfig, RealtimeTool } from '../../types';
import { until } from '../helpers';
import { FakeWebSocket } from './fake-ws';

vi.mock('ws', async () => (await import('./fake-ws')).fakeWsModule);

import { float32ToPcm16, pcm16ToFloat32 } from '../../audio';
import { mulawToFloat32 } from '../../codec';
import { GeminiRealtimeAdapter } from '../../realtime/gemini-realtime';

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const audioPart = (data: Buffer | string, mimeType = 'audio/pcm;rate=24000') => ({
  inlineData: { mimeType, data: Buffer.from(data).toString('base64') },
});

function tone(rate: number, seconds: number): Buffer {
  const samples = new Float32Array(rate * seconds);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / rate);
  }
  return float32ToPcm16(samples);
}

const peakOf = (samples: Float32Array) =>
  samples.slice(400, 7600).reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);

function toolOf(name: string, execute: RealtimeTool['execute'], maxResultLength?: number) {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: {} },
    execute,
    ...(maxResultLength !== undefined && { maxResultLength }),
  } satisfies RealtimeTool;
}

describe('GeminiRealtimeAdapter', () => {
  let adapter: GeminiRealtimeAdapter;
  let ws: FakeWebSocket;
  let log: unknown[];
  let audio: Buffer[];

  afterEach(() => {
    adapter?.close();
    vi.useRealTimers();
  });

  async function connect(config: Partial<RealtimeSessionConfig> = {}) {
    adapter = new GeminiRealtimeAdapter({
      provider: 'gemini',
      apiKey: 'test-gemini-key',
      ...config,
    });
    log = [];
    audio = [];
    adapter.on('audio', (chunk) => audio.push(chunk));
    adapter.on('transcript', (text, role) => log.push([role, text]));
    adapter.on('speech_start', () => log.push('speech_start'));
    adapter.on('turn_end', () => log.push('turn_end'));
    adapter.on('tool_call', (name, args) => log.push(['tool_call', name, args]));
    adapter.on('error', (error) => log.push(['error', error.message]));
    const connecting = adapter.connect();
    ws = FakeWebSocket.last;
    ws.accept();
    ws.receive({ setupComplete: {} });
    await connecting;
    return ws.sent()[0]!;
  }

  const content = (serverContent: Record<string, unknown>) => ws.receive({ serverContent });
  const model = (...parts: unknown[]) => content({ modelTurn: { parts } });

  describe('session setup', () => {
    it('sends the key in a header, not the URL, and describes the session', async () => {
      const setup = await connect({
        model: 'gemini-2.0-flash-live',
        voice: 'Kore',
        instructions: 'You are a pirate assistant',
        tools: [toolOf('get_weather', async () => null)],
      });
      expect(ws.url).toBe(
        'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
      );
      expect(ws.options).toEqual({ headers: { 'x-goog-api-key': 'test-gemini-key' } });
      expect(setup).toEqual({
        setup: {
          model: 'models/gemini-2.0-flash-live',
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: { parts: [{ text: 'You are a pirate assistant' }] },
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'get_weather',
                  description: 'get_weather tool',
                  parameters: { type: 'object', properties: {} },
                },
              ],
            },
          ],
        },
      });
    });

    it('defaults the model and voice, and leaves out what is not configured', async () => {
      expect(await connect({ tools: [] })).toEqual({
        setup: {
          model: 'models/gemini-3.8-live',
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
      });
    });

    it('rejects connect() with the error Gemini answers the setup with, without an event', async () => {
      adapter = new GeminiRealtimeAdapter({ provider: 'gemini', apiKey: 'k' });
      const onError = vi.fn();
      adapter.on('error', onError);
      const connecting = adapter.connect();
      FakeWebSocket.last.accept();
      FakeWebSocket.last.receive({ error: { code: 400, message: 'bad model' } });
      await expect(connecting).rejects.toThrow('bad model');
      expect(onError).not.toHaveBeenCalled();
    });
  });

  it('sends audio and text as realtime input, and has nothing to truncate', async () => {
    await connect();
    adapter.pushAudio(Buffer.from([1, 2, 3, 4]));
    adapter.sendText('Hello Gemini');
    adapter.truncate(100);
    expect(ws.sent()).toEqual([
      { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'AQIDBA==' } } },
      { realtimeInput: { text: 'Hello Gemini' } },
    ]);
  });

  it('reports an error of an open session, also one without a message', async () => {
    await connect();
    ws.receive({ error: { message: 'quota exceeded' } });
    ws.receive({ error: { code: 13 } });
    expect(log).toEqual([
      ['error', 'quota exceeded'],
      ['error', 'Gemini error (code: 13)'],
    ]);
  });

  describe('a turn', () => {
    it('gathers the transcripts, the user first, and ends with turn_end', async () => {
      await connect();
      content({ inputTranscription: { text: 'What is' } });
      content({ inputTranscription: { text: ' two plus two?' } });
      model(audioPart('four'));
      content({ outputTranscription: { text: 'Two plus' } });
      content({ outputTranscription: { text: ' two is four.' } });
      expect(log).toEqual(['speech_start', ['user', 'What is two plus two?']]);
      content({ turnComplete: true });
      expect(log.slice(2)).toEqual([['assistant', 'Two plus two is four.'], 'turn_end']);
      expect(audio.map(String)).toEqual(['four']);

      content({ turnComplete: true });
      expect(log.slice(4)).toEqual(['turn_end']);
    });

    it('takes text parts as the transcript when none is sent, but never thoughts', async () => {
      await connect();
      model(
        { text: '**Thinking about it**', thought: true },
        { text: 'It is ' },
        { text: 'sunny.' }
      );
      content({ turnComplete: true });
      model({ text: 'dropped' });
      content({ outputTranscription: { text: 'Four.' }, turnComplete: true });
      expect(log).toEqual([
        ['assistant', 'It is sunny.'],
        'turn_end',
        ['assistant', 'Four.'],
        'turn_end',
      ]);
    });

    it('says what was spoken so far when the user interrupts', async () => {
      await connect();
      content({ outputTranscription: { text: 'Once upon' } });
      content({ interrupted: true });
      content({ turnComplete: true });
      expect(log).toEqual([['assistant', 'Once upon'], 'speech_start', 'turn_end']);
    });

    it('interrupt() drops the audio of the turn in progress, and only of that one', async () => {
      await connect();
      adapter.interrupt();
      model(audioPart('a'));
      adapter.interrupt();
      model(audioPart('dropped'));
      content({ turnComplete: true });
      model(audioPart('b'));
      adapter.interrupt();
      content({ interrupted: true });
      model(audioPart('c'));
      expect(audio.map(String)).toEqual(['a', 'b', 'c']);
    });

    it('carries nothing of a broken turn into the next connection', async () => {
      await connect();
      content({ inputTranscription: { text: 'lost' } });
      content({ outputTranscription: { text: 'lost too' } });
      adapter.interrupt();
      ws.drop(1011);
      const again = adapter.connect();
      ws = FakeWebSocket.last;
      ws.accept();
      ws.receive({ setupComplete: {} });
      await again;
      log.length = 0;
      model(audioPart('new'));
      content({ turnComplete: true });
      expect(log).toEqual(['turn_end']);
      expect(audio.map(String)).toEqual(['new']);
    });
  });

  describe('tool calls', () => {
    async function responsesTo(functionCalls: unknown[]) {
      ws.receive({ toolCall: { functionCalls } });
      let messages: Array<Record<string, unknown>> = [];
      await until(() => {
        messages = [...messages, ...ws.sent()];
        expect(messages).toHaveLength(1);
      });
      return (messages[0]!.toolResponse as { functionResponses: unknown[] }).functionResponses;
    }

    it('answers all calls of a message in one toolResponse', async () => {
      await connect({
        tools: [
          toolOf('echo', async (args) => args),
          toolOf('void', async () => undefined),
          toolOf('boom', async () => Promise.reject(new Error('Tool exploded'))),
        ],
      });
      expect(
        await responsesTo([
          { id: 'a', name: 'echo', args: { city: 'London' } },
          { id: 'b', name: 'void', args: {} },
          { id: 'c', name: 'missing' },
          { id: 'd', name: 'boom' },
          { name: 'echo' },
        ])
      ).toEqual([
        { id: 'a', name: 'echo', response: { result: { city: 'London' } } },
        { id: 'b', name: 'void', response: { result: null } },
        { id: 'c', name: 'missing', response: { error: 'Unknown tool: missing' } },
        { id: 'd', name: 'boom', response: { error: 'Tool exploded' } },
        { id: 'echo-4', name: 'echo', response: { result: {} } },
      ]);
      expect(log[0]).toEqual(['tool_call', 'echo', { city: 'London' }]);
      expect(log).toHaveLength(5);
    });

    it("cuts a result longer than the tool's maxResultLength, as text", async () => {
      await connect({ tools: [toolOf('dump', async () => ({ rows: 'x'.repeat(5000) }), 100)] });
      const [response] = await responsesTo([{ id: 'd', name: 'dump' }]);
      const { result } = (response as { response: { result: string } }).response;
      expect(result.length).toBeLessThan(200);
      expect(result).toContain('characters of this tool result were left out');
    });

    it.each([
      ['describes the images of a result made of parts', false],
      ['adds them as inlineData with toolImages', true],
    ])('%s', async (_title, toolImages) => {
      const result = {
        type: 'tool-content',
        content: [
          { type: 'text', text: 'Screenshot of example.com' },
          { type: 'image', data: PNG, mediaType: 'image/png' },
        ],
      };
      await connect({ tools: [toolOf('shot', async () => result)], toolImages });
      expect(await responsesTo([{ id: 's', name: 'shot' }])).toEqual([
        {
          id: 's',
          name: 'shot',
          response: { result: 'Screenshot of example.com\n[image/png image, 70 B]' },
          ...(toolImages && { parts: [{ inlineData: { mimeType: 'image/png', data: PNG } }] }),
        },
      ]);
    });
  });

  describe('audioFormat pcmu', () => {
    it('decodes μ-law input and sends it as 16 kHz PCM', async () => {
      await connect({ audioFormat: 'pcmu' });
      adapter.pushAudio(Buffer.alloc(0));
      for (let i = 0; i < 10; i++) adapter.pushAudio(Buffer.alloc(160, 0x80));
      const chunks = ws
        .sent()
        .map((message) => (message.realtimeInput as { audio: Record<string, string> }).audio);
      expect(new Set(chunks.map((chunk) => chunk.mimeType))).toEqual(
        new Set(['audio/pcm;rate=16000'])
      );
      const pcm = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.data!, 'base64')));
      expect(pcm.length).toBeGreaterThan(2 * 320 * 10 - 400);
      expect(pcm.length).toBeLessThanOrEqual(2 * 320 * 10);
      expect(pcm16ToFloat32(pcm)[1600]).toBeCloseTo(0.98, 1);
    });

    it.each([
      ['the rate of its MIME type', 48000, 'audio/pcm;rate=48000'],
      ['24 kHz without one', 24000, 'audio/pcm'],
      ['24 kHz for a rate of 0', 24000, 'audio/pcm;rate=0'],
    ])('turns the output into 8 kHz μ-law, reading it at %s', async (_case, rate, mimeType) => {
      await connect({ audioFormat: 'pcmu' });
      const pcm = tone(rate, 1);
      for (let offset = 0; offset < pcm.length; offset += 4801) {
        model(audioPart(pcm.subarray(offset, offset + 4801), mimeType));
      }
      content({ turnComplete: true });

      expect(Buffer.concat(audio)).toHaveLength(8000);
      const peak = peakOf(mulawToFloat32(Buffer.concat(audio)));
      expect(peak).toBeGreaterThan(0.35);
      expect(peak).toBeLessThan(0.45);
    });

    it.each([
      ['Gemini hears the user', () => content({ interrupted: true })],
      ['the caller interrupts', () => adapter.interrupt()],
    ])('forgets the audio still held when %s', async (_case, interrupt) => {
      await connect({ audioFormat: 'pcmu' });
      model(audioPart(tone(24000, 0.1)));
      const heard = Buffer.concat(audio).length;
      expect(heard).toBeLessThan(800);
      interrupt();
      content({ turnComplete: true });
      expect(Buffer.concat(audio)).toHaveLength(heard);
      expect(audio.every((chunk) => chunk.length > 0)).toBe(true);
    });
  });

  describe('speech_start', () => {
    const user = (text: string, finished = false) =>
      content({ inputTranscription: { text, finished } });
    const answer = () => model(audioPart('x'));
    const starts = () => log.filter((entry) => entry === 'speech_start').length;

    it('fires once for an utterance whose transcript keeps coming while the model answers', async () => {
      await connect();
      user('What is');
      answer();
      user(' the weather?');
      answer();
      user(' today');
      expect(starts()).toBe(1);
    });

    it('ignores a late tail of the answered utterance after the model finished', async () => {
      await connect();
      user('Hello');
      answer();
      content({ turnComplete: true });
      user(' there');
      expect(starts()).toBe(1);
    });

    it('fires for new speech after the model finished, once the last utterance ended', async () => {
      await connect();
      user('Hello there', true);
      answer();
      content({ turnComplete: true });
      user('Wait');
      user(' a moment');
      expect(starts()).toBe(2);
    });

    it('fires for speech after a pause when no transcript was marked finished', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await connect();
      user('Hello');
      answer();
      content({ turnComplete: true });
      vi.setSystemTime(Date.now() + 1_499);
      user(' there');
      expect(starts()).toBe(1);
      vi.setSystemTime(Date.now() + 1_500);
      user('Wait');
      expect(starts()).toBe(2);
    });

    it('counts only an interruption as barge-in while the model generates', async () => {
      await connect();
      user('Tell me a story', true);
      answer();
      user('Stop');
      expect(starts()).toBe(1);
      content({ interrupted: true });
      user(' please');
      expect(starts()).toBe(2);
    });
  });
});
