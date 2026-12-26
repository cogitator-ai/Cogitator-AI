import { describe, it, expect } from 'vitest';
import { EnergyVAD } from '../../vad/energy-vad';

const CHUNK = 480;
const silence = () => new Float32Array(CHUNK);
const speech = (level = 0.5) => new Float32Array(CHUNK).fill(level);

describe('EnergyVAD', () => {
  it('goes from silence to speech, through a short pause, to its end after 500 ms', () => {
    const vad = new EnergyVAD();
    expect(vad.process(silence())).toEqual({ type: 'silence' });
    expect(vad.process(speech())).toEqual({ type: 'speech_start' });
    expect(vad.process(speech(0.25))).toEqual({ type: 'speech', probability: 0.25 });

    for (let i = 0; i < 16; i++) {
      expect(vad.process(silence())).toEqual({ type: 'speech', probability: 0 });
    }
    expect(vad.process(speech()).type).toBe('speech');
    for (let i = 0; i < 16; i++) {
      expect(vad.process(silence()).type).toBe('speech');
    }
    expect(vad.process(silence())).toEqual({ type: 'speech_end', duration: 90 });
    expect(vad.process(silence())).toEqual({ type: 'silence' });
  });

  it('counts the next utterance from zero', () => {
    const vad = new EnergyVAD({ silenceDuration: 30 });
    for (let turn = 0; turn < 2; turn++) {
      expect(vad.process(speech())).toEqual({ type: 'speech_start' });
      expect(vad.process(silence())).toEqual({ type: 'speech_end', duration: 30 });
    }
  });

  it('needs a level above the threshold', () => {
    const vad = new EnergyVAD({ threshold: 0.5 });
    expect(vad.process(speech(0.5))).toEqual({ type: 'silence' });
    expect(vad.process(speech(0.51))).toEqual({ type: 'speech_start' });
  });

  it('hears 0.01 by default, not less', () => {
    expect(new EnergyVAD().process(speech(0.009)).type).toBe('silence');
    expect(new EnergyVAD().process(speech(0.011)).type).toBe('speech_start');
  });

  it('gives a probability of at most 1 and ignores an empty chunk', () => {
    const vad = new EnergyVAD();
    vad.process(speech());
    expect(vad.process(speech(3))).toEqual({ type: 'speech', probability: 1 });
    expect(vad.process(new Float32Array(0))).toEqual({ type: 'silence' });
    expect(vad.process(speech()).type).toBe('speech');
  });

  it('starts over after reset', () => {
    const vad = new EnergyVAD({ silenceDuration: 60 });
    vad.process(speech());
    vad.process(speech());
    vad.process(silence());
    vad.reset();

    expect(vad.process(speech())).toEqual({ type: 'speech_start' });
    expect(vad.process(silence()).type).toBe('speech');
    expect(vad.process(silence())).toEqual({ type: 'speech_end', duration: 30 });
  });

  it('clones with the same settings and a fresh state', () => {
    const vad = new EnergyVAD({ threshold: 0.1, silenceDuration: 100, sampleRate: 8000 });
    expect(vad.process(new Float32Array(160).fill(0.5)).type).toBe('speech_start');
    const copy = vad.clone();
    expect(copy.sampleRate).toBe(8000);
    expect(copy.process(new Float32Array(160).fill(0.05)).type).toBe('silence');
    expect(copy.process(new Float32Array(160).fill(0.5)).type).toBe('speech_start');
    expect(copy.process(new Float32Array(799)).type).toBe('speech');
    expect(copy.process(new Float32Array(1)).type).toBe('speech_end');
    expect(vad.process(new Float32Array(160).fill(0.5)).type).toBe('speech');
  });
});
