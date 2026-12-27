import { describe, it, expect } from 'vitest';
import { base64Encode, base64Decode } from '../tools/base64';
import { createToolContext } from './helpers/tool-context';

const encode = (data: string, urlSafe?: boolean) =>
  base64Encode.execute({ data, urlSafe }, createToolContext());
const decode = (data: string, urlSafe?: boolean) =>
  base64Decode.execute({ data, urlSafe }, createToolContext());

describe('base64_encode and base64_decode', () => {
  it.each([
    ['Hello, World!', 'SGVsbG8sIFdvcmxkIQ=='],
    ['🎉 Party!', '8J+OiSBQYXJ0eSE='],
    ['', ''],
  ])('turn %j into %j and back', async (text, encoded) => {
    expect(await encode(text)).toEqual({ result: encoded, urlSafe: false });
    expect(await decode(encoded)).toEqual({ result: text, urlSafe: false });
  });

  it('use the alphabet for URLs only when asked to', async () => {
    const text = '>>>>>>??????';
    expect(await encode(text)).toMatchObject({ result: 'Pj4+Pj4+Pz8/Pz8/' });
    expect(await encode(text, true)).toEqual({ result: 'Pj4-Pj4-Pz8_Pz8_', urlSafe: true });
    expect(await decode('Pj4-Pj4-Pz8_Pz8_', true)).toEqual({ result: text, urlSafe: true });
  });

  it.each(['SGVsbG8', 'SGVsbG8='])('decode %s, padded or not', async (data) => {
    expect(await decode(data)).toMatchObject({ result: 'Hello' });
  });

  it.each([
    ['other characters', 'not base64!!!', false],
    ['the alphabet for URLs unasked', 'Pj4-', false],
    ['the plain alphabet in a URL', 'Pj4+', true],
    ['text after the padding', 'SG==SG==', false],
    ['more padding than there can be', 'S===', false],
    ['a length no text has', 'SGVsb', false],
  ])('refuse %s', async (_name, data, urlSafe) => {
    expect(await decode(data, urlSafe)).toEqual({ error: 'Invalid base64 input' });
  });
});
