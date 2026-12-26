import { wavHeader } from '@cogitator-ai/types';
import { resampleBandLimited } from './resampler.js';

export function float32ToPcm16(samples: Float32Array): Buffer {
  const buffer = Buffer.alloc(samples.length * 2);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return buffer;
}

export function pcm16ToFloat32(buffer: Buffer): Float32Array {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const samples = new Float32Array(Math.floor(buffer.length / 2));
  for (let i = 0; i < samples.length; i++) {
    const val = view.getInt16(i * 2, true);
    samples[i] = val < 0 ? val / 0x8000 : val / 0x7fff;
  }
  return samples;
}

export function pcmToWav(pcm: Buffer, sampleRate = 16000): Buffer {
  return Buffer.concat([wavHeader(sampleRate, pcm.length), pcm]);
}

/** The size a WAV header gives when it was written before the audio, as in a stream */
const UNKNOWN_WAV_SIZE = 0xffffffff;

export function wavToPcm(wav: Buffer): { samples: Float32Array; sampleRate: number } {
  if (
    wav.length < 44 ||
    wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('Invalid WAV file');
  }
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let sampleRate: number | undefined;
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const chunkId = wav.toString('ascii', offset, offset + 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const streamed = chunkId === 'data' && chunkSize === UNKNOWN_WAV_SIZE;
    if (!streamed && offset + 8 + chunkSize > wav.length) {
      throw new Error('Truncated WAV chunk');
    }
    if (chunkId === 'fmt ' && chunkSize >= 16) {
      const numChannels = view.getUint16(offset + 10, true);
      const bitsPerSample = view.getUint16(offset + 22, true);
      if (bitsPerSample !== 16 || numChannels !== 1) {
        throw new Error(
          `Unsupported WAV format: ${numChannels}ch ${bitsPerSample}bit (expected mono 16-bit)`
        );
      }
      sampleRate = view.getUint32(offset + 12, true);
    }
    if (chunkId === 'data') {
      if (sampleRate === undefined) throw new Error('WAV file missing fmt chunk');
      const pcmData = wav.subarray(offset + 8, streamed ? undefined : offset + 8 + chunkSize);
      return { samples: pcm16ToFloat32(pcmData), sampleRate };
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  throw new Error('WAV file missing data chunk');
}

/**
 * Converts float samples from one rate to another. Integer rates go through a band-limited
 * windowed-sinc filter (`Resampler`): downsampling removes what the new rate cannot hold instead
 * of aliasing it, and upsampling interpolates without imaging. Fractional rates fall back to
 * linear interpolation, which aliases on downsampling. The output has
 * `round(samples.length * toRate / fromRate)` samples. Use a `Resampler` for a stream cut in
 * chunks, so the filter's state carries across them.
 */
export function resample(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate <= 0 || toRate <= 0) {
    throw new Error(`Sample rates must be positive, got fromRate=${fromRate}, toRate=${toRate}`);
  }
  if (fromRate === toRate) return new Float32Array(samples);
  if (Number.isInteger(fromRate) && Number.isInteger(toRate)) {
    return resampleBandLimited(samples, fromRate, toRate);
  }
  return resampleLinear(samples, fromRate, toRate);
}

function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  const ratio = fromRate / toRate;
  const outputLength = Math.round(samples.length / ratio);
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const srcIndex = i * ratio;
    const floor = Math.floor(srcIndex);
    const frac = srcIndex - floor;
    const a = samples[floor] ?? 0;
    const b = samples[Math.min(floor + 1, samples.length - 1)] ?? 0;
    output[i] = a + frac * (b - a);
  }
  return output;
}

export function calculateRMS(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const s of samples) sum += s * s;
  return Math.sqrt(sum / samples.length);
}

export type DetectedAudioFormat = 'wav' | 'mp3' | 'ogg' | 'flac' | 'webm' | 'mp4';

const AUDIO_MIME_TYPES: Record<DetectedAudioFormat, string> = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  webm: 'audio/webm',
  mp4: 'audio/mp4',
};

const MP3_BITRATES = {
  mpeg1: [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  mpeg2: [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_SAMPLE_RATES = [44100, 48000, 32000];

/** The bytes the MP3 (MPEG Layer III) frame at `offset` takes, or null when none starts there */
function mp3FrameLength(audio: Buffer, offset: number): number | null {
  if (audio[offset] !== 0xff || (audio[offset + 1]! & 0xe6) !== 0xe2) return null;
  const version = (audio[offset + 1]! >> 3) & 3;
  const kbps = MP3_BITRATES[version === 3 ? 'mpeg1' : 'mpeg2'][(audio[offset + 2]! >> 4) - 1];
  const baseRate = MP3_SAMPLE_RATES[(audio[offset + 2]! >> 2) & 3];
  if (version === 1 || kbps === undefined || baseRate === undefined) return null;
  const sampleRate = version === 3 ? baseRate : version === 2 ? baseRate / 2 : baseRate / 4;
  const padding = (audio[offset + 2]! >> 1) & 1;
  return Math.floor(((version === 3 ? 144 : 72) * kbps * 1000) / sampleRate) + padding;
}

/**
 * Whether MP3 frames follow each other from the start. Raw PCM16 can begin like one frame, so the
 * next one has to start where the first ends, when the audio is that long.
 */
function startsWithMp3Frames(audio: Buffer): boolean {
  const length = mp3FrameLength(audio, 0);
  if (length === null) return false;
  return audio.length < length + 4 || mp3FrameLength(audio, length) !== null;
}

/**
 * Detect a containerized audio format from its magic bytes.
 * Returns `null` for headerless data such as raw PCM16.
 */
export function detectAudioFormat(audio: Buffer): DetectedAudioFormat | null {
  if (audio.length < 4) return null;
  const ascii4 = audio.toString('ascii', 0, 4);
  if (ascii4 === 'RIFF' && audio.length >= 12 && audio.toString('ascii', 8, 12) === 'WAVE') {
    return 'wav';
  }
  if (ascii4 === 'OggS') return 'ogg';
  if (ascii4 === 'fLaC') return 'flac';
  if (audio.toString('ascii', 0, 3) === 'ID3') return 'mp3';
  if (startsWithMp3Frames(audio)) return 'mp3';
  if (audio[0] === 0x1a && audio[1] === 0x45 && audio[2] === 0xdf && audio[3] === 0xa3) {
    return 'webm';
  }
  if (audio.length >= 8 && audio.toString('ascii', 4, 8) === 'ftyp') return 'mp4';
  return null;
}

export function audioMimeType(format: DetectedAudioFormat): string {
  return AUDIO_MIME_TYPES[format];
}
