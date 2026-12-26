import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockCreate, clientConfigs } = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  clientConfigs: [] as unknown[],
}));

vi.mock('openai', () => ({
  default: class {
    audio = { speech: { create: mockCreate } };
    constructor(config: unknown) {
      clientConfigs.push(config);
    }
  },
}));

import { OpenAITTS } from '../../tts/openai-tts';

const model = 'gpt-4o-mini-tts';

describe('OpenAITTS over the Speech API', () => {
  const tts = new OpenAITTS({ apiKey: 'test-key', model });

  beforeEach(() => {
    mockCreate.mockReset().mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
  });

  it('sends the text with the default voice and returns the audio', async () => {
    expect(await tts.synthesize('Hello world')).toEqual(Buffer.from([1, 2, 3]));
    expect(mockCreate.mock.calls).toEqual([[{ model, voice: 'alloy', input: 'Hello world' }]]);
  });

  it('passes the options of the call on', async () => {
    await tts.synthesize('test', {
      voice: 'nova',
      speed: 1.5,
      format: 'mp3',
      instructions: 'Speak slowly and calmly',
    });
    expect(mockCreate).toHaveBeenCalledWith({
      model,
      voice: 'nova',
      input: 'test',
      speed: 1.5,
      response_format: 'mp3',
      instructions: 'Speak slowly and calmly',
    });
  });

  it('calls PCM16 pcm, and names its rate', async () => {
    await tts.synthesize('test', { format: 'pcm16' });
    expect(mockCreate.mock.calls[0]![0]).toMatchObject({ response_format: 'pcm' });
    expect(tts.rawSampleRates).toEqual({ pcm16: 24000 });
  });

  it('uses the configured voice unless the call names one', async () => {
    const custom = new OpenAITTS({ apiKey: 'test-key', model: 'tts-1-hd', voice: 'sage' });
    await custom.synthesize('test');
    await custom.synthesize('test', { voice: 'echo' });
    expect(mockCreate.mock.calls.map(([params]) => params as unknown)).toMatchObject([
      { model: 'tts-1-hd', voice: 'sage' },
      { model: 'tts-1-hd', voice: 'echo' },
    ]);
  });

  it('talks to the server of baseURL, with the model such servers offer', async () => {
    clientConfigs.length = 0;
    await new OpenAITTS({ apiKey: 'k', baseURL: 'http://localhost:8880/v1' }).synthesize('test');
    expect(clientConfigs).toEqual([{ apiKey: 'k', baseURL: 'http://localhost:8880/v1' }]);
    expect(mockCreate.mock.calls[0]![0]).toMatchObject({ model });
  });

  it.each([
    ['μ-law', 'test', { format: 'mulaw' }, 'does not return μ-law'],
    ['an empty text', ' ', {}, 'text must not be empty'],
  ] as const)('refuses %s without a request', async (_name, text, options, message) => {
    await expect(tts.synthesize(text, options)).rejects.toThrow(message);
    await expect(tts.streamSynthesize(text, options).next()).rejects.toThrow(message);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  describe('streamSynthesize()', () => {
    it('yields the chunks as they come', async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([10, 20]));
          controller.enqueue(new Uint8Array([30, 40]));
          controller.close();
        },
      });
      mockCreate.mockResolvedValue(new Response(body));
      const chunks: Buffer[] = [];
      for await (const chunk of tts.streamSynthesize('test')) chunks.push(chunk);
      expect(chunks).toEqual([Buffer.from([10, 20]), Buffer.from([30, 40])]);
    });

    it('cancels the download when the reader stops early', async () => {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => controller.enqueue(new Uint8Array([1])),
        cancel,
      });
      mockCreate.mockResolvedValue(new Response(body));
      for await (const chunk of tts.streamSynthesize('test')) {
        expect(chunk).toEqual(Buffer.from([1]));
        break;
      }
      expect(cancel).toHaveBeenCalledOnce();
    });

    it('yields the audio whole when the body cannot be read in chunks', async () => {
      mockCreate.mockResolvedValue({
        body: {},
        arrayBuffer: async () => new Uint8Array([5, 6]).buffer,
      });
      const chunks: Buffer[] = [];
      for await (const chunk of tts.streamSynthesize('test')) chunks.push(chunk);
      expect(chunks).toEqual([Buffer.from([5, 6])]);
    });

    it('fails for an answer without a body', async () => {
      mockCreate.mockResolvedValue(new Response(null));
      await expect(tts.streamSynthesize('test').next()).rejects.toThrow('empty response body');
    });
  });
});
