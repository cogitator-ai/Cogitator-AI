import { describe, expect, it } from 'vitest';
import { cpusToNanoCpus, parseMemory } from '../utils/parse-resources';

const MB = 1024 * 1024;

describe('parseMemory', () => {
  it.each([
    ['1024', 1024],
    ['512B', 512],
    ['10KB', 10 * 1024],
    ['64k', 64 * 1024],
    ['256mb', 256 * MB],
    ['256 MB', 256 * MB],
    ['512m', 512 * MB],
    [' 128MiB ', 128 * MB],
    ['1.5GB', 1536 * MB],
    ['2g', 2048 * MB],
    ['1GiB', 1024 * MB],
    ['1TB', 1024 * 1024 * MB],
    ['1.0001KB', 1024],
  ])('reads %j as %d bytes', (text, bytes) => {
    expect(parseMemory(text)).toBe(bytes);
  });

  it.each(['', 'abc', 'MB', '-1MB', '5PB', '5MiBs', '1e9', '1.MB', '10MB; true'])(
    'refuses %j',
    (text) => {
      expect(() => parseMemory(text)).toThrow('Invalid memory format');
    }
  );
});

describe('cpusToNanoCpus', () => {
  it('gives Docker whole nano CPUs', () => {
    expect([2, 0.25, 0.1234567891].map(cpusToNanoCpus)).toEqual([
      2_000_000_000, 250_000_000, 123_456_789,
    ]);
  });
});
