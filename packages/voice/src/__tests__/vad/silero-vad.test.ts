import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockRun = vi.fn();
const mockCreate = vi.fn();

class MockTensor {
  constructor(
    public type: string,
    public data: unknown,
    public dims?: number[]
  ) {}
}

vi.mock('onnxruntime-node', () => {
  return {
    InferenceSession: {
      create: (...args: unknown[]) => mockCreate(...args),
    },
    Tensor: MockTensor,
  };
});

import { SileroVAD } from '../../vad/silero-vad';

function mockModelOutput(probability: number) {
  mockRun.mockResolvedValue({
    output: { data: new Float32Array([probability]) },
    hn: { data: new Float32Array(128) },
    cn: { data: new Float32Array(128) },
  });
}

describe('SileroVAD', () => {
  let vad: SileroVAD;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreate.mockResolvedValue({ run: mockRun });
    mockModelOutput(0.1);
    vad = new SileroVAD({ modelPath: '/fake/silero_vad.onnx' });
  });

  it('loads the model on the first process() when init() was not called', async () => {
    await expect(vad.process(new Float32Array(512))).resolves.toEqual({ type: 'silence' });
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('handles overlapping process() calls one after another', async () => {
    const v8 = new SileroVAD({ modelPath: '/fake/silero_vad.onnx', sampleRate: 8000 });
    await v8.init();
    mockRun.mockClear();
    let fed = 0;
    mockRun.mockImplementation(async (feeds: Record<string, { data: ArrayLike<number> }>) => {
      fed += feeds.input!.data.length;
      await new Promise((resolve) => setImmediate(resolve));
      return {
        output: { data: new Float32Array([0.1]) },
        hn: { data: new Float32Array(128) },
        cn: { data: new Float32Array(128) },
      };
    });
    await Promise.all(Array.from({ length: 16 }, () => v8.process(new Float32Array(160))));
    expect(mockRun).toHaveBeenCalledTimes(Math.floor((16 * 160) / 256));
    expect(fed).toBe(10 * 256);
  });

  it('fails the call when the model cannot be loaded, and loads it on a later call', async () => {
    mockCreate.mockRejectedValueOnce(new Error('bad model'));
    await expect(vad.process(new Float32Array(512))).rejects.toThrow('bad model');
    await expect(vad.process(new Float32Array(512))).resolves.toEqual({ type: 'silence' });
  });

  it('init() loads the model of the config once', async () => {
    await vad.init();
    await vad.init();
    expect(mockCreate.mock.calls).toEqual([['/fake/silero_vad.onnx']]);
  });

  it('speech starts at the threshold and ends after 500 ms of silence', async () => {
    const frame = () => vad.process(new Float32Array(512));
    mockModelOutput(0.49);
    expect(await frame()).toEqual({ type: 'silence' });
    mockModelOutput(0.5);
    expect(await frame()).toEqual({ type: 'speech_start' });
    mockModelOutput(0.75);
    expect(await frame()).toEqual({ type: 'speech', probability: 0.75 });

    mockModelOutput(0.1);
    for (let i = 0; i < 15; i++) {
      expect(await frame()).toEqual({ type: 'speech', probability: 0 });
    }
    expect(await frame()).toEqual({ type: 'speech_end', duration: 64 });
    expect(await frame()).toEqual({ type: 'silence' });
  });

  it('takes a threshold', async () => {
    const strict = new SileroVAD({ modelPath: '/fake/model.onnx', threshold: 0.9 });
    mockModelOutput(0.7);
    expect((await strict.process(new Float32Array(512))).type).toBe('silence');
  });

  it('says whether speech goes on for an empty chunk, without running the model', async () => {
    expect(await vad.process(new Float32Array(0))).toEqual({ type: 'silence' });
    mockModelOutput(0.9);
    await vad.process(new Float32Array(512));
    mockRun.mockClear();
    expect(await vad.process(new Float32Array(0))).toEqual({ type: 'speech', probability: 0 });
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('reset() forgets that speech was going on', async () => {
    mockModelOutput(0.9);
    await vad.process(new Float32Array(512));
    expect((await vad.process(new Float32Array(512))).type).toBe('speech');
    vad.reset();
    expect((await vad.process(new Float32Array(512))).type).toBe('speech_start');
  });

  it('dispose() lets go of the model, which clones keep', async () => {
    await vad.init();
    const other = vad.clone();
    vad.dispose();
    await other.process(new Float32Array(512));
    expect(mockCreate).toHaveBeenCalledTimes(1);
    await vad.process(new Float32Array(512));
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  describe('clone()', () => {
    it('shares the loaded model and keeps a state of its own', async () => {
      await vad.init();
      const other = vad.clone();
      expect(other).not.toBe(vad);
      expect(other.sampleRate).toBe(vad.sampleRate);

      mockModelOutput(0.9);
      expect((await vad.process(new Float32Array(512))).type).toBe('speech_start');
      mockModelOutput(0.1);
      expect((await other.process(new Float32Array(512))).type).toBe('silence');
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('loads the model once for a template and clones made before init', async () => {
      const early = vad.clone();
      await Promise.all([vad.init(), early.init()]);
      expect(mockCreate).toHaveBeenCalledTimes(1);
      const late = vad.clone();
      await expect(late.process(new Float32Array(512))).resolves.toEqual({ type: 'silence' });
    });

    it('lets a clone load the model the template has not loaded yet', async () => {
      const early = vad.clone();
      await early.init();
      await expect(vad.process(new Float32Array(512))).resolves.toEqual({ type: 'silence' });
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });
  });
});
