import { describe, it, expect } from 'vitest';
import {
  pcmToWav,
  wavToPcm,
  resample,
  calculateRMS,
  float32ToPcm16,
  pcm16ToFloat32,
  detectAudioFormat,
} from '../audio';

function pcm16(...values: number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 2);
  values.forEach((value, i) => buffer.writeInt16LE(value, i * 2));
  return buffer;
}

describe('PCM16 and float samples', () => {
  it('writes little-endian PCM16 and clamps what is louder than full scale', () => {
    const pcm = float32ToPcm16(new Float32Array([0, 0.5, -0.5, 1, -1, 1.5, -1.5]));
    expect(pcm).toEqual(pcm16(0, 16383, -16384, 32767, -32768, 32767, -32768));
  });

  it('reads PCM16 back to the range of -1 to 1', () => {
    const samples = pcm16ToFloat32(pcm16(0, 16384, -16384, 32767, -32768));
    expect(samples[1]).toBeCloseTo(0.5, 3);
    expect([samples[0], samples[2], samples[3], samples[4]]).toEqual([0, -0.5, 1, -1]);
  });

  it('ignores a trailing odd byte', () => {
    expect(Array.from(pcm16ToFloat32(Buffer.from([0xff, 0x7f, 0x01])))).toEqual([1]);
  });

  it('reads from a Buffer view with a non-zero byteOffset', () => {
    const backing = Buffer.from([0xaa, 0x00, 0x80, 0xbb]);
    expect(Array.from(pcm16ToFloat32(backing.subarray(1, 3)))).toEqual([-1]);
  });
});

describe('WAV', () => {
  const wav = pcmToWav(pcm16(1000, -1000, 32767), 44100);

  function chunk(id: string, data: Buffer): Buffer {
    const header = Buffer.alloc(8);
    header.write(id, 'ascii');
    header.writeUInt32LE(data.length, 4);
    return Buffer.concat([header, data]);
  }

  function patched(offset: number, value: number, bytes: 2 | 4): Buffer {
    const copy = Buffer.from(wav);
    copy.writeUIntLE(value, offset, bytes);
    return copy;
  }

  it('writes the 44-byte header of mono 16-bit PCM, at 16 kHz unless told otherwise', () => {
    const file = pcmToWav(pcm16(1, 2));
    expect(file.toString('ascii', 0, 4)).toBe('RIFF');
    expect(file.readUInt32LE(4)).toBe(40);
    expect(file.toString('ascii', 8, 16)).toBe('WAVEfmt ');
    expect(file.readUInt32LE(16)).toBe(16);
    expect(file.readUInt16LE(20)).toBe(1);
    expect(file.readUInt16LE(22)).toBe(1);
    expect(file.readUInt32LE(24)).toBe(16000);
    expect(file.readUInt32LE(28)).toBe(32000);
    expect(file.readUInt16LE(32)).toBe(2);
    expect(file.readUInt16LE(34)).toBe(16);
    expect(file.toString('ascii', 36, 40)).toBe('data');
    expect(file.readUInt32LE(40)).toBe(4);
    expect(file.subarray(44)).toEqual(pcm16(1, 2));
  });

  it('reads back the samples and the rate', () => {
    const { samples, sampleRate } = wavToPcm(wav);
    expect(sampleRate).toBe(44100);
    expect(samples).toHaveLength(3);
    expect(samples[0]).toBeCloseTo(1000 / 32767, 6);
    expect(samples[1]).toBeCloseTo(-1000 / 32768, 6);
    expect(samples[2]).toBe(1);
  });

  it('skips other chunks before the audio and stops at its end', () => {
    const file = Buffer.concat([
      wav.subarray(0, 36),
      chunk('LIST', Buffer.from('INFO')),
      wav.subarray(36),
      chunk('LIST', Buffer.from('tail')),
    ]);
    expect(wavToPcm(file).samples).toHaveLength(3);
  });

  it('finds fmt after another chunk, and what follows a chunk of odd length', () => {
    const odd = Buffer.concat([chunk('JUNK', Buffer.from('abc')), Buffer.alloc(1)]);
    const file = Buffer.concat([
      wav.subarray(0, 12),
      odd,
      wav.subarray(12, 36),
      odd,
      wav.subarray(36),
    ]);
    expect(wavToPcm(file)).toEqual(wavToPcm(wav));
    expect(() => wavToPcm(Buffer.concat([wav.subarray(0, 12), wav.subarray(36), wav]))).toThrow(
      'missing fmt chunk'
    );
  });

  it('reads to the end of a stream whose header was written before its size was known', () => {
    expect(wavToPcm(patched(40, 0xffffffff, 4)).samples).toHaveLength(3);
  });

  it.each([
    ['text', Buffer.from('not a wav'), 'Invalid WAV file'],
    ['a header cut short', wav.subarray(0, 43), 'Invalid WAV file'],
    ['another container', Buffer.concat([Buffer.from('RIFX'), wav.subarray(4)]), 'Invalid WAV'],
    [
      'another RIFF file',
      Buffer.concat([wav.subarray(0, 8), Buffer.from('AVI '), wav.subarray(12)]),
      'Invalid WAV file',
    ],
    ['stereo', patched(22, 2, 2), '2ch 16bit'],
    ['8 bits', patched(34, 8, 2), '1ch 8bit'],
    ['audio cut short', wav.subarray(0, wav.length - 1), 'Truncated WAV chunk'],
    ['no audio', Buffer.concat([wav.subarray(0, 36), chunk('LIST', Buffer.alloc(8))]), 'missing'],
  ])('refuses %s', (_name, file, message) => {
    expect(() => wavToPcm(file)).toThrow(message);
  });
});

describe('resample', () => {
  it('returns a copy when the rates match', () => {
    const input = new Float32Array([1, 2, 3]);
    const output = resample(input, 16000, 16000);
    expect(output).toEqual(input);
    expect(output).not.toBe(input);
  });

  it('interpolates linearly for fractional rates', () => {
    const output = resample(new Float32Array([0, 1, 2, 3]), 0.5, 1);
    expect(Array.from(output)).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3]);
  });

  it.each([
    [0, 8000],
    [8000, 0],
    [-1, 8000],
  ])('refuses the rates %d and %d', (from, to) => {
    expect(() => resample(new Float32Array(4), from, to)).toThrow('must be positive');
  });
});

describe('calculateRMS', () => {
  it('is 0 for silence and for nothing, and the level of what sounds', () => {
    expect(calculateRMS(new Float32Array(0))).toBe(0);
    expect(calculateRMS(new Float32Array(100))).toBe(0);
    expect(calculateRMS(new Float32Array(100).fill(-0.5))).toBeCloseTo(0.5, 5);
    const sine = Float32Array.from({ length: 16000 }, (_, i) =>
      Math.sin((2 * Math.PI * 440 * i) / 16000)
    );
    expect(calculateRMS(sine)).toBeCloseTo(Math.SQRT1_2, 4);
  });
});

/** Two MP3 frames with this header, the second one `length` bytes after the first */
function mp3(header: number[], length: number): Buffer {
  const frames = Buffer.alloc(length * 2);
  frames.set(header, 0);
  frames.set(header, length);
  return frames;
}

describe('detectAudioFormat', () => {
  it.each([
    ['wav', pcmToWav(Buffer.alloc(4), 16000)],
    ['mp3', Buffer.concat([Buffer.from('ID3'), Buffer.alloc(8)])],
    ['mp3', Buffer.from([0xff, 0xfb, 0x90, 0x00])],
    ['mp3', mp3([0xff, 0xfb, 0x92, 0x00], 418)],
    ['mp3', mp3([0xff, 0xf3, 0x40, 0xc0], 104)],
    ['mp3', mp3([0xff, 0xe3, 0x40, 0xc0], 208)],
    ['ogg', Buffer.from('OggS')],
    ['flac', Buffer.from('fLaC')],
    ['webm', Buffer.from([0x1a, 0x45, 0xdf, 0xa3])],
    ['mp4', Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftyp')])],
  ])('detects %s', (format, data) => {
    expect(detectAudioFormat(data)).toBe(format);
  });

  it.each([
    ['raw silence', Buffer.alloc(64)],
    ['fewer than 4 bytes', Buffer.from('ID3')],
    ['an ADTS AAC frame', Buffer.from([0xff, 0xf1, 0x50, 0x80])],
    ['a quiet negative sample', Buffer.from([0xff, 0x1b, 0x00, 0x00])],
    ['a loud sample like an MP3 frame', mp3([0xff, 0xfb, 0x90, 0x00], 500)],
    ['samples of -1', Buffer.alloc(64, 0xff)],
    ['a RIFF file that is not WAVE', Buffer.from('RIFF\0\0\0\0AVI ')],
    ['part of the WebM magic', Buffer.from([0x1a, 0x45, 0xdf, 0x00])],
  ])('returns null for %s', (_name, data) => {
    expect(detectAudioFormat(data)).toBeNull();
  });
});
