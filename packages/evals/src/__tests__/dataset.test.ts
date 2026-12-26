import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Dataset } from '../datasets';

const five = Dataset.from(['a', 'b', 'c', 'd', 'e'].map((input) => ({ input, expected: input })));
const inputs = (dataset: Dataset) => dataset.cases.map((c) => c.input);

describe('Dataset', () => {
  it('holds its cases, which cannot be changed, and iterates over them', () => {
    expect(five.length).toBe(5);
    expect([...five]).toEqual(five.cases);
    expect(five.cases[0]).toEqual({ input: 'a', expected: 'a' });
    expect(Object.isFrozen(five.cases)).toBe(true);
    expect([...Dataset.from([])]).toEqual([]);
  });

  it('loads the cases of a CSV and of a JSONL file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evals-dataset-'));
    try {
      writeFileSync(join(dir, 'cases.csv'), 'input,expected\na,b\n');
      writeFileSync(join(dir, 'cases.jsonl'), '{"input": "a", "expected": "b"}\n');

      const loaded = [
        await Dataset.fromCsv(join(dir, 'cases.csv')),
        await Dataset.fromJsonl(join(dir, 'cases.jsonl')),
      ];
      expect(loaded.map((dataset) => dataset.cases)).toEqual([
        [{ input: 'a', expected: 'b' }],
        [{ input: 'a', expected: 'b' }],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a case the schema refuses', () => {
    expect(() => Dataset.from([{ input: 'ok' }, { input: 42 as unknown as string }])).toThrow(
      'expected string'
    );
  });

  it('filters into a dataset of its own', () => {
    expect(inputs(five.filter((c) => c.input > 'c'))).toEqual(['d', 'e']);
    expect(five.length).toBe(5);
  });

  it.each([
    [0, 0],
    [-1, 0],
    [3, 3],
    [100, 5],
  ])('samples %i as %i different cases', (n, size) => {
    const sampled = inputs(five.sample(n));

    expect(new Set(sampled).size).toBe(size);
    expect(sampled).toHaveLength(size);
    expect(inputs(five)).toEqual(expect.arrayContaining(sampled));
  });

  it('shuffles without losing a case or touching the original', () => {
    const shuffled = inputs(five.shuffle({ seed: 7 }));

    expect(shuffled).not.toEqual(inputs(five));
    expect([...shuffled].sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(inputs(five)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(inputs(five.shuffle()).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('picks the same cases for a seed in every release, others for another seed', () => {
    const twenty = Dataset.from(Array.from({ length: 20 }, (_, i) => ({ input: String(i) })));
    const pick = (seed: number | string) => inputs(twenty.sample(5, { seed })).join(' ');

    expect(pick(42)).toBe('7 15 12 8 11');
    expect(pick('nightly')).toBe('4 0 18 2 11');
    expect(new Set([1, 2, 1.2, 1.7, -1, 2 ** 32 - 1].map(pick)).size).toBe(6);
  });
});
