import { describe, it, expect } from 'vitest';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as nodeSign,
  verify as nodeVerify,
} from 'node:crypto';
import { pluginCall, runPlugin } from '../helpers/run-plugin';

interface CompressionOutput {
  result: string;
  originalSize: number;
  resultSize: number;
  ratio?: number;
  error?: string;
}

interface SigningOutput {
  publicKey?: string;
  privateKey?: string;
  signature?: string;
  valid?: boolean;
  algorithm: string;
  error?: string;
}

const compression = pluginCall<CompressionOutput>('compression', 'compression');
const signing = pluginCall<SigningOutput>('signing', 'signing');

const TEXTS = [
  '',
  'a',
  'hello hello hello',
  'The quick brown fox jumps over the lazy dog. '.repeat(300),
  'Привет мир 😀'.repeat(50),
  randomBytes(3000).toString('base64'),
  'ab'.repeat(40000),
];

describe('compression plugin', () => {
  it.each([0, 1, 6, 9])('produces gzip that zlib can inflate (level %i)', (level) => {
    for (const text of TEXTS) {
      const out = compression({ data: text, operation: 'compress', level });
      expect(out.error).toBeUndefined();
      expect(gunzipSync(Buffer.from(out.result, 'base64')).toString('utf8')).toBe(text);
    }
  });

  it('inflates gzip produced by zlib at every level', () => {
    for (const text of TEXTS) {
      for (const level of [1, 6, 9]) {
        const gz = gzipSync(Buffer.from(text, 'utf8'), { level }).toString('base64');
        const out = compression({ data: gz, operation: 'decompress' });
        expect(out.error).toBeUndefined();
        expect(out.result).toBe(text);
      }
    }
  });

  it('round-trips binary data with base64 encodings', () => {
    const bin = randomBytes(5000);
    const compressed = compression({
      data: bin.toString('base64'),
      operation: 'compress',
      inputEncoding: 'base64',
    });
    expect(gunzipSync(Buffer.from(compressed.result, 'base64')).equals(bin)).toBe(true);

    const restored = compression({
      data: gzipSync(bin).toString('base64'),
      operation: 'decompress',
      outputEncoding: 'base64',
    });
    expect(Buffer.from(restored.result, 'base64').equals(bin)).toBe(true);
  });

  it('actually compresses repetitive data', () => {
    const out = compression({ data: 'abc'.repeat(10000), operation: 'compress', level: 1 });
    expect(out.resultSize).toBeLessThan(out.originalSize / 10);
  });

  it('detects corrupted gzip payloads', () => {
    const gz = gzipSync(Buffer.from('important data '.repeat(20)));
    gz[gz.length - 9] ^= 0xff;
    const corrupted = compression({ data: gz.toString('base64'), operation: 'decompress' });
    expect(corrupted.error).toBeDefined();

    const notGzip = compression({ data: 'aGVsbG8=', operation: 'decompress' });
    expect(notGzip.error).toContain('Invalid gzip header');
  });

  it('reads every optional field a gzip header may have', () => {
    const plain = gzipSync(Buffer.from('payload'));
    const flags = 2 | 4 | 8 | 16;
    const header = Buffer.concat([
      plain.subarray(0, 3),
      Buffer.from([flags]),
      plain.subarray(4, 10),
      Buffer.from([3, 0, 1, 2, 3]),
      Buffer.from('name.txt\0a comment\0'),
      Buffer.from([0, 0]),
    ]);
    const data = Buffer.concat([header, plain.subarray(10)]).toString('base64');
    expect(compression({ data, operation: 'decompress' }).result).toBe('payload');
  });

  it('reads every member of a file and the zeros that pad it', () => {
    const open = (...parts: Buffer[]) =>
      compression({ data: Buffer.concat(parts).toString('base64'), operation: 'decompress' });
    const [one, two] = [gzipSync('one '.repeat(50)), gzipSync('two')];
    expect(open(one, two, gzipSync('')).result).toBe(`${'one '.repeat(50)}two`);
    expect(open(two, Buffer.alloc(300)).result).toBe('two');
    expect(open(two, Buffer.from('garbage after the end')).error).toContain('Invalid gzip header');
    two[two.length - 8] ^= 1;
    expect(open(one, two).error).toContain('CRC32 mismatch');
  });

  it.each([8, 16])('refuses a header whose text (flag %i) never ends', (flag) => {
    const header = Buffer.from([0x1f, 0x8b, 8, flag, 0, 0, 0, 0, 0, 255]);
    const data = Buffer.concat([header, Buffer.alloc(20, 1)]).toString('base64');
    expect(compression({ data, operation: 'decompress' }).error).toContain('Truncated');
  });

  it('refuses a wrong checksum, a wrong size, another method and a cut stream', () => {
    const change = (index: number, value: number) => {
      const gz = gzipSync(Buffer.from('important data '.repeat(20)));
      gz[index < 0 ? gz.length + index : index] ^= value;
      return gz;
    };
    const open = (gz: Buffer) =>
      compression({ data: gz.toString('base64'), operation: 'decompress' }).error;
    expect(open(change(-8, 1))).toContain('CRC32 mismatch');
    expect(open(change(-1, 1))).toContain('size mismatch');
    expect(open(change(2, 1))).toContain('Unsupported compression method');
    expect(open(change(3, 4))).toContain('Truncated');
    const whole = change(0, 0);
    for (const length of [0, 10, 17, 18, whole.length - 1]) {
      expect(open(whole.subarray(0, length)), String(length)).toBeTruthy();
    }
  });

  it('reports sizes and the ratio of compressed to plain', () => {
    const data = 'abcd'.repeat(1000);
    const packed = compression({ data, operation: 'compress' });
    const size = Buffer.from(packed.result, 'base64').length;
    const ratio = Math.round((size / 4000) * 100) / 100;
    expect(packed).toMatchObject({ originalSize: 4000, resultSize: size, ratio });
    expect(compression({ data: packed.result, operation: 'decompress' })).toMatchObject({
      originalSize: size,
      resultSize: 4000,
      ratio,
    });
  });

  it('validates level and operation', () => {
    expect(compression({ data: 'x', operation: 'compress', level: 10 }).error).toContain('level');
    expect(compression({ data: 'x', operation: 'compress', level: 2.5 }).error).toContain('level');
    expect(compression({ data: 'x', operation: 'explode' }).error).toContain('Unknown operation');
  });
});

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function nodeKeys(seed: Buffer) {
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = createPublicKey(privateKey);
  const rawPublic = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { privateKey, publicKey, rawPublic };
}

describe('signing plugin', () => {
  it('requires a seed for generateKeypair because WASM has no secure RNG', () => {
    const result = runPlugin<SigningOutput>('signing', 'signing', {
      operation: 'generateKeypair',
      algorithm: 'ed25519',
    });
    expect(result.code).toBe(1);
    expect(result.output.error).toContain('seed');
    expect(result.output.algorithm).toBe('ed25519');
  });

  it('derives the same public key as node:crypto from a seed', () => {
    const seed = randomBytes(32);
    const out = signing({
      operation: 'generateKeypair',
      algorithm: 'ed25519',
      seed: seed.toString('hex'),
    });
    expect(out.privateKey).toBe(seed.toString('hex'));
    expect(out.publicKey).toBe(nodeKeys(seed).rawPublic.toString('hex'));
  });

  it.each([
    [9, 0, 0],
    [1, 0, 1],
    [3, 1, 0],
    [2, 1, 1],
  ])('signs as node:crypto does and verifies it, seed %i', (byte, keySign, signatureSign) => {
    const seed = Buffer.alloc(32, byte);
    const { privateKey, rawPublic } = nodeKeys(seed);
    const [first] = nodeSign(null, Buffer.from('original'), privateKey).subarray(31);
    expect([rawPublic[31] >> 7, first >> 7]).toEqual([keySign, signatureSign]);
    for (const message of ['original', '', 'Привет 😀']) {
      const out = signing({
        operation: 'sign',
        algorithm: 'ed25519',
        privateKey: seed.toString('hex'),
        message,
      });
      const expected = nodeSign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex');
      expect(out.signature).toBe(expected);

      const verified = signing({
        operation: 'verify',
        algorithm: 'ed25519',
        publicKey: rawPublic.toString('hex'),
        signature: expected,
        message,
      });
      expect(verified.valid).toBe(true);
    }
  });

  it('works with base64-encoded keys and signatures (padded)', () => {
    const seed = randomBytes(32);
    const { publicKey } = nodeKeys(seed);
    const keys = signing({
      operation: 'generateKeypair',
      algorithm: 'ed25519',
      seed: seed.toString('base64'),
      encoding: 'base64',
    });
    expect(keys.privateKey).toBe(seed.toString('base64'));

    const signed = signing({
      operation: 'sign',
      algorithm: 'ed25519',
      privateKey: keys.privateKey,
      message: 'msg',
      encoding: 'base64',
    });
    expect(signed.error).toBeUndefined();
    expect(
      nodeVerify(null, Buffer.from('msg'), publicKey, Buffer.from(signed.signature!, 'base64'))
    ).toBe(true);
  });

  it('rejects tampered messages, signatures and invalid public keys', () => {
    const seed = randomBytes(32);
    const { privateKey, rawPublic } = nodeKeys(seed);
    const signature = nodeSign(null, Buffer.from('original'), privateKey).toString('hex');

    expect(
      signing({
        operation: 'verify',
        algorithm: 'ed25519',
        publicKey: rawPublic.toString('hex'),
        signature,
        message: 'tampered',
      }).valid
    ).toBe(false);

    const badKey = Buffer.alloc(32, 0xff).toString('hex');
    expect(
      signing({
        operation: 'verify',
        algorithm: 'ed25519',
        publicKey: badKey,
        signature,
        message: 'original',
      }).valid
    ).toBe(false);
  });

  it('refuses a signature moved to another value of the same point, or cut', () => {
    const seed = randomBytes(32);
    const { privateKey, rawPublic } = nodeKeys(seed);
    const signature = nodeSign(null, Buffer.from('original'), privateKey);
    const verify = (bytes: Buffer) =>
      signing({
        operation: 'verify',
        algorithm: 'ed25519',
        publicKey: rawPublic.toString('hex'),
        signature: bytes.toString('hex'),
        message: 'original',
      }).valid;
    expect(verify(signature)).toBe(true);
    for (const index of [0, 31, 32, 63]) {
      const tampered = Buffer.from(signature);
      tampered[index] ^= 1;
      expect(verify(tampered), String(index)).toBe(false);
    }
    const order = 0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3edn;
    const s = BigInt(`0x${Buffer.from(signature.subarray(32)).reverse().toString('hex')}`) + order;
    const malleable = Buffer.from(s.toString(16).padStart(64, '0'), 'hex').reverse();
    expect(verify(Buffer.concat([signature.subarray(0, 32), malleable]))).toBe(false);
    expect(verify(signature.subarray(0, 63))).not.toBe(true);
  });

  it.each([
    [{ algorithm: 'rsa' }, 'Only ed25519'],
    [{ operation: 'encrypt' }, 'Unknown operation'],
    [{ encoding: 'utf8' }, 'Unsupported encoding'],
    [{ operation: 'sign' }, 'privateKey required'],
    [{ operation: 'sign', message: undefined, privateKey: 'ab' }, 'message required'],
    [{ publicKey: undefined }, 'publicKey required'],
    [{ signature: undefined }, 'signature required'],
    [{ message: undefined }, 'message required'],
    [{ publicKey: 'ab' }, 'Invalid public key length'],
    [{ signature: 'ab' }, 'Invalid signature length'],
  ])('answers an error, never a verdict, to %j', (change, message) => {
    const out = signing({
      operation: 'verify',
      algorithm: 'ed25519',
      publicKey: 'ab'.repeat(32),
      signature: 'ab'.repeat(64),
      message: 'x',
      ...change,
    });
    expect(out.error).toContain(message);
    expect(out.valid).toBeUndefined();
  });

  it('validates key and seed lengths', () => {
    expect(
      signing({ operation: 'generateKeypair', algorithm: 'ed25519', seed: 'abcd' }).error
    ).toContain('Invalid seed length');
    expect(
      signing({ operation: 'sign', algorithm: 'ed25519', privateKey: 'abcd', message: 'x' }).error
    ).toContain('Invalid private key length');
  });
});
