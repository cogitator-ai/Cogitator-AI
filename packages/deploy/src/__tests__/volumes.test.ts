import { describe, it, expect } from 'vitest';
import { projectVolumePaths, sharedVolumeName, volumeName } from '../volumes';
import { trimEdges, trimTrailing } from '../utils/text';

describe('volume names and paths', () => {
  it.each([
    [{ path: './data' }, 'data'],
    [{ path: './.cogitator/memory.db' }, 'cogitator_memory_db'],
    [{ name: '__Chat History__', path: './x' }, 'chat_history'],
    [{ path: '___' }, 'data'],
    [{ path: `./${'a'.repeat(29)}-b` }, 'a'.repeat(29)],
  ])('names %j as %s', (volume, expected) => {
    expect(volumeName(volume)).toBe(expected);
  });

  it('finds volumes that would share one by accident, not by a name they were given', () => {
    expect(sharedVolumeName([{ path: 'my-data' }, { path: 'my_data' }])).toEqual({
      name: 'my_data',
      paths: ['my-data', 'my_data'],
    });
    expect(sharedVolumeName([{ path: 'a', name: 'x' }, { path: 'x' }])?.name).toBe('x');
    expect(
      sharedVolumeName([
        { path: 'a', name: 'x' },
        { path: 'b', name: 'x' },
      ])
    ).toBeUndefined();
    expect(sharedVolumeName([{ path: 'a' }, { path: 'b' }])).toBeUndefined();
  });

  it('keeps project volume paths without their trailing slashes', () => {
    expect(
      projectVolumePaths([{ path: './data/' }, { path: '/var/lib/x' }, { path: '../up' }])
    ).toEqual(['data']);
  });
});

describe('trimming in linear time', () => {
  it('trims the end only', () => {
    expect(trimTrailing('a//', '/')).toBe('a');
    expect(trimTrailing('//a', '/')).toBe('//a');
  });

  it('trims both edges', () => {
    expect(trimEdges('__a_b__', '_')).toBe('a_b');
    expect(trimEdges('___', '_')).toBe('');
  });

  it('does not backtrack over a long run of the trimmed character', () => {
    const long = 300_000;
    const started = performance.now();
    trimTrailing(`${'/'.repeat(long)}a`, '/');
    trimEdges(`a${'_'.repeat(long)}a`, '_');
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
