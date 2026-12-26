import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PipelineSession } from '../../pipeline/pipeline-session';
import type {
  STTProvider,
  STTStream,
  TTSOptions,
  TTSProvider,
  VADEvent,
  VADProvider,
  VoiceAgentRunner,
} from '../../types';
import { EnergyVAD } from '../../vad/energy-vad';
import { until } from '../helpers';

class FakeStream extends EventEmitter implements STTStream {
  readonly written: Buffer[] = [];
  closes = 0;
  failure: Error | undefined;

  write(chunk: Buffer): void {
    this.written.push(chunk);
  }

  async close() {
    this.closes++;
    if (this.failure) throw this.failure;
    return { text: 'what was said' };
  }
}

const chunk = (value: number) => Buffer.from([value, 0]);
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('PipelineSession', () => {
  let streams: FakeStream[];
  let stt: STTProvider;
  let synthesized: Array<[string, TTSOptions | undefined]>;
  let tts: TTSProvider;
  let agent: { run: ReturnType<typeof vi.fn<VoiceAgentRunner['run']>> };
  let vadEvents: VADEvent[];
  let vad: VADProvider & { resets: number };
  let session: PipelineSession;

  beforeEach(() => {
    streams = [];
    stt = {
      name: 'fake',
      transcribe: vi.fn(),
      createStream: () => {
        const stream = new FakeStream();
        streams.push(stream);
        return stream;
      },
    };
    synthesized = [];
    tts = {
      name: 'fake',
      synthesize: vi.fn(),
      async *streamSynthesize(text, options) {
        synthesized.push([text, options]);
        yield Buffer.from('chunk1');
        yield Buffer.from('chunk2');
      },
    };
    agent = { run: vi.fn(async () => ({ content: 'the answer' })) };
    vadEvents = [];
    vad = {
      name: 'scripted',
      resets: 0,
      process: () => vadEvents.shift() ?? { type: 'silence' },
      reset() {
        this.resets++;
      },
    };
  });

  afterEach(async () => {
    await session.close();
  });

  function record() {
    const log: unknown[] = [];
    session.on('speech_start', () => log.push('speech_start'));
    session.on('speech_end', () => log.push('speech_end'));
    session.on('transcript', (text, isFinal) => log.push([isFinal ? 'final' : 'partial', text]));
    session.on('agent_response', (text) => log.push(['response', text]));
    session.on('audio', (audio) => log.push(String(audio)));
    session.on('turn_end', () => log.push('turn_end'));
    session.on('error', (error) => log.push(['error', error.message]));
    return log;
  }

  it('hears an utterance through the VAD, answers it and speaks the answer', async () => {
    const ttsOptions = { format: 'pcm16' as const, speed: 1.2 };
    session = new PipelineSession({ stt, tts, agent, vad, ttsOptions });
    const log = record();

    vadEvents = [
      { type: 'silence' },
      { type: 'speech_start' },
      { type: 'speech', probability: 0.9 },
      { type: 'speech_end', duration: 100 },
      { type: 'silence' },
    ];
    for (let i = 0; i < 5; i++) session.pushAudio(chunk(i));
    await until(() => expect(log).toContain('turn_end'));

    expect(streams).toHaveLength(1);
    expect(streams[0]!.written).toEqual([chunk(1), chunk(2), chunk(3)]);
    expect(agent.run).toHaveBeenCalledOnce();
    expect(agent.run).toHaveBeenCalledWith('what was said', {
      sessionId: session.id,
      signal: expect.any(AbortSignal),
    });
    expect(synthesized).toEqual([['the answer', ttsOptions]]);
    expect(log).toEqual([
      'speech_start',
      'speech_end',
      ['response', 'the answer'],
      'chunk1',
      'chunk2',
      'turn_end',
    ]);
    expect(session.currentState).toBe('idle');
  });

  it('hears the next utterance after endAudio cut one short', async () => {
    session = new PipelineSession({ stt, tts, agent, vad: new EnergyVAD() });
    const log = record();
    const loud = Buffer.alloc(320, 0x30);
    for (let turn = 1; turn <= 2; turn++) {
      session.pushAudio(loud);
      session.pushAudio(loud);
      session.endAudio();
      await until(() => expect(log.filter((entry) => entry === 'turn_end')).toHaveLength(turn));
    }
    expect(agent.run).toHaveBeenCalledTimes(2);
  });

  it('without a VAD listens from the first chunk until endAudio', async () => {
    session = new PipelineSession({ stt, tts, agent });
    const log = record();
    session.pushAudio(chunk(1));
    session.pushAudio(chunk(2));
    streams[0]!.emit('partial', 'wha');
    streams[0]!.emit('final', { text: 'what was said' });
    expect(session.currentState).toBe('listening');
    session.endAudio();
    session.endAudio();
    await until(() => expect(log).toContain('turn_end'));

    expect(streams).toHaveLength(1);
    expect(streams[0]!.written).toEqual([chunk(1), chunk(2)]);
    expect(streams[0]!.closes).toBe(1);
    expect(log.slice(0, 3)).toEqual([
      ['partial', 'wha'],
      ['final', 'what was said'],
      ['response', 'the answer'],
    ]);
  });

  it('does nothing on endAudio when nobody spoke', async () => {
    session = new PipelineSession({ stt, tts, agent });
    session.endAudio();
    await flush();
    expect(streams).toHaveLength(0);
    expect(agent.run).not.toHaveBeenCalled();
    expect(session.currentState).toBe('idle');
  });

  it('interrupt() while speaking drops the rest of the audio and resets the VAD', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let returned = false;
    tts.streamSynthesize = async function* () {
      try {
        yield Buffer.from('first');
        await gate;
        yield Buffer.from('never heard');
      } finally {
        returned = true;
      }
    };
    session = new PipelineSession({ stt, tts, agent, vad });
    const log = record();
    const turn = session.sendText('hello');
    await until(() => expect(log).toContain('first'));
    const resets = vad.resets;

    session.interrupt();
    expect(session.currentState).toBe('idle');
    expect(vad.resets).toBe(resets + 1);
    release();
    await turn;
    await until(() => expect(returned).toBe(true));
    expect(log).toEqual([['response', 'the answer'], 'first']);
  });

  it('interrupt() while listening drops the utterance', async () => {
    session = new PipelineSession({ stt, tts, agent });
    const log = record();
    session.pushAudio(chunk(1));
    session.interrupt();
    streams[0]!.emit('final', { text: 'late' });
    session.endAudio();
    await flush();
    expect(streams[0]!.closes).toBe(1);
    expect(agent.run).not.toHaveBeenCalled();
    expect(log).toEqual([]);

    session.pushAudio(chunk(2));
    expect(streams[1]!.written).toEqual([chunk(2)]);
  });

  it('close() aborts the turn in flight instead of waiting for a hung agent', async () => {
    let signal: AbortSignal | undefined;
    let answer!: (reply: { content: string }) => void;
    agent.run.mockImplementation((_input, context) => {
      signal = context?.signal;
      return new Promise((resolve) => (answer = resolve));
    });
    session = new PipelineSession({ stt, tts, agent });
    const log = record();
    void session.sendText('hello');
    await until(() => expect(signal).toBeDefined());
    expect(signal!.aborted).toBe(false);

    await session.close();
    expect(signal!.aborted).toBe(true);
    answer({ content: 'late' });
    await flush();
    expect(log).toEqual([]);
    expect(synthesized).toEqual([]);
  });

  it('does nothing once closed, and lets go of the STT stream', async () => {
    session = new PipelineSession({ stt, tts, agent });
    session.pushAudio(chunk(1));
    await session.close();
    session.pushAudio(chunk(2));
    session.endAudio();
    await session.sendText('hello');
    await flush();
    expect(streams).toHaveLength(1);
    expect(streams[0]!.written).toEqual([chunk(1)]);
    expect(streams[0]!.closes).toBe(1);
    expect(agent.run).not.toHaveBeenCalled();
  });

  describe('errors reach the caller and leave the session ready for the next turn', () => {
    async function recovers(log: unknown[]) {
      expect(session.currentState).toBe('idle');
      log.length = 0;
      await session.sendText('again');
      expect(log).toEqual([['response', 'the answer'], 'chunk1', 'chunk2', 'turn_end']);
    }

    it('of the agent', async () => {
      agent.run.mockRejectedValueOnce(new Error('agent down'));
      session = new PipelineSession({ stt, tts, agent });
      const log = record();
      await session.sendText('hello');
      expect(log).toEqual([['error', 'agent down']]);
      await recovers(log);
    });

    it('of the TTS', async () => {
      const working = tts.streamSynthesize;
      tts.streamSynthesize = async function* () {
        yield Buffer.from('part');
        throw new Error('tts quota');
      };
      session = new PipelineSession({ stt, tts, agent });
      const log = record();
      await session.sendText('hello');
      expect(log).toEqual([['response', 'the answer'], 'part', ['error', 'tts quota']]);
      tts.streamSynthesize = working;
      await recovers(log);
    });

    it('of a transcription that cannot start, told once', async () => {
      const working = stt.createStream;
      stt.createStream = () => {
        throw new Error('no stream');
      };
      session = new PipelineSession({ stt, tts, agent });
      const log = record();
      session.pushAudio(chunk(1));
      session.pushAudio(chunk(2));
      session.endAudio();
      await until(() => expect(session.currentState).toBe('idle'));
      expect(log).toEqual([['error', 'no stream']]);
      stt.createStream = working;
      session.pushAudio(chunk(3));
      expect(streams[0]!.written).toEqual([chunk(3)]);
    });

    it('of the transcription', async () => {
      session = new PipelineSession({ stt, tts, agent });
      const log = record();
      session.pushAudio(chunk(1));
      streams[0]!.emit('error', new Error('lost the connection'));
      streams[0]!.failure = new Error('no transcript');
      session.endAudio();
      await until(() => expect(log).toHaveLength(2));
      expect(log).toEqual([
        ['error', 'lost the connection'],
        ['error', 'no transcript'],
      ]);
      expect(agent.run).not.toHaveBeenCalled();
      await recovers(log);
    });
  });
});
