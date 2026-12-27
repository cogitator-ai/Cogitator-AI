import { afterEach, describe, expect, it } from 'vitest';
import { Agent, Cogitator } from '@cogitator-ai/core';
import { startFakeProvider, type FakeProvider } from '@cogitator-ai/test-utils';
import {
  DeepgramSTT,
  ElevenLabsTTS,
  OpenAISTT,
  OpenAITTS,
  VoicePipeline,
  createCogitatorRunner,
  float32ToPcm16,
  pcmToWav,
} from '@cogitator-ai/voice';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

describe('Voice: a pipeline on a server with the speech API of OpenAI', () => {
  let speech: FakeProvider | undefined;
  let model: FakeOllama | undefined;
  let cogitator: Cogitator | undefined;

  afterEach(async () => {
    await cogitator?.close();
    await model?.close();
    await speech?.close();
  });

  it('uploads the recording, asks the agent and speaks its answer', async () => {
    speech = await startFakeProvider();
    speech.reply(({ path }) => ({
      type: 'json',
      body: path.endsWith('/transcriptions') ? { text: 'turn on the lights' } : { spoken: 'yes' },
    }));
    model = await startFakeOllama(
      (messages) => ({ content: `You said: ${messages.at(-1)!.content}` }),
      ['qwen2.5:0.5b']
    );
    cogitator = new Cogitator({ llm: { providers: { ollama: { baseUrl: model.url } } } });
    const connection = { apiKey: 'speech-key', baseURL: `${speech.url}/v1` };
    const pipeline = new VoicePipeline({
      stt: new OpenAISTT(connection),
      tts: new OpenAITTS(connection),
      agent: createCogitatorRunner(
        cogitator,
        new Agent({ name: 'lights', model: 'ollama/qwen2.5:0.5b', instructions: 'Repeat.' })
      ),
    });

    const result = await pipeline.process(
      pcmToWav(float32ToPcm16(new Float32Array(1600).fill(0.3)), 16_000)
    );

    expect(result.transcript).toBe('turn on the lights');
    expect(result.response).toBe('You said: turn on the lights');
    expect(JSON.parse(result.audio.toString())).toEqual({ spoken: 'yes' });
    const [upload, synthesis] = speech.requests;
    expect(upload).toMatchObject({
      method: 'POST',
      path: '/v1/audio/transcriptions',
      headers: {
        authorization: 'Bearer speech-key',
        'content-type': expect.stringContaining('multipart/form-data'),
      },
    });
    expect(synthesis).toMatchObject({
      path: '/v1/audio/speech',
      body: { input: 'You said: turn on the lights' },
    });
  });
});

const SENTENCE = 'The weather in Paris is sunny today.';
const openaiKey = process.env.OPENAI_API_KEY;
const deepgramKey = process.env.DEEPGRAM_API_KEY;
const elevenLabsKey = process.env.ELEVENLABS_API_KEY;

describe('Voice: the hosted speech APIs', () => {
  it.skipIf(!openaiKey)('OpenAI understands what OpenAI said', async () => {
    const audio = await new OpenAITTS({ apiKey: openaiKey! }).synthesize(SENTENCE);
    const { text } = await new OpenAISTT({ apiKey: openaiKey! }).transcribe(audio);
    expect(text.toLowerCase()).toContain('paris');
  });

  it.skipIf(!elevenLabsKey || !deepgramKey)(
    'Deepgram understands what ElevenLabs streamed',
    async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of new ElevenLabsTTS({ apiKey: elevenLabsKey! }).streamSynthesize(
        SENTENCE
      )) {
        chunks.push(chunk);
      }
      const { text } = await new DeepgramSTT({ apiKey: deepgramKey! }).transcribe(
        Buffer.concat(chunks)
      );
      expect(text.toLowerCase()).toContain('paris');
    }
  );
});
