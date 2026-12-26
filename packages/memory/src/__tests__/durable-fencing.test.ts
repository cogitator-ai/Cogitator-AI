import { describe, expect, it } from 'vitest';
import type { MemoryEntry } from '@cogitator-ai/types';
import { DURABLE_FENCE, durableFencesOf, withoutStaleDurableEntries } from '../compaction';

function entry(
  id: string,
  metadata?: Record<string, unknown>,
  fields: Partial<MemoryEntry> = {}
): MemoryEntry {
  return {
    id,
    threadId: 't',
    message: { role: 'assistant', content: id },
    tokenCount: 1,
    createdAt: new Date(0),
    ...(metadata && { metadata }),
    ...fields,
  };
}

const ids = (entries: MemoryEntry[]) => entries.map(({ id }) => id);

describe('withoutStaleDurableEntries', () => {
  it('drops entries of an older lease epoch that come after a newer one of the same run', () => {
    const entries = [
      entry('plain'),
      entry('first', { durableRun: 'run_a/s1', durableEpoch: 1 }),
      entry(
        'fence',
        { durableRun: 'run_a/fence-2', durableEpoch: 2 },
        { type: 'custom', event: { kind: DURABLE_FENCE } }
      ),
      entry('late', { durableRun: 'run_a/s1', durableEpoch: 1 }),
      entry('other run', { durableRun: 'run_b/s1', durableEpoch: 1 }),
      entry('second', { durableRun: 'run_a/s2', durableEpoch: 2 }),
      entry('no epoch', { durableRun: 'run_a/s1' }),
      entry('no run', { durableEpoch: 0 }),
    ];

    expect(ids(withoutStaleDurableEntries(entries))).toEqual([
      'plain',
      'first',
      'fence',
      'other run',
      'second',
      'no epoch',
      'no run',
    ]);
  });

  it('drops a late write by the fence the thread keeps when the list does not hold the fence', () => {
    const stale = { durableRun: 'run_a/s1', durableEpoch: 1 };
    const fences = { run_a: { epoch: 2, seq: 5, at: '2026-01-01T00:00:05.000Z' } };
    const at = (second: number) => new Date(`2026-01-01T00:00:0${second}.000Z`);

    const kept = withoutStaleDurableEntries(
      [
        entry('before by place', stale, { seq: 4, createdAt: at(9) }),
        entry('at the fence', stale, { seq: 5, createdAt: at(9) }),
        entry('after by place', stale, { seq: 6, createdAt: at(1) }),
        entry('before by time', stale, { createdAt: at(5) }),
        entry('after by time', stale, { createdAt: at(6) }),
        entry('other run', { durableRun: 'run_b/s1', durableEpoch: 1 }, { seq: 7 }),
        entry('new owner', { durableRun: 'run_a/s1', durableEpoch: 2 }, { seq: 8 }),
      ],
      fences
    );

    expect(ids(kept)).toEqual([
      'before by place',
      'at the fence',
      'before by time',
      'other run',
      'new owner',
    ]);
  });
});

describe('durableFencesOf', () => {
  it('reads the fences of a thread and passes over what is not one', () => {
    const at = '2026-01-01T00:00:00.000Z';

    expect(
      durableFencesOf({
        title: 'Trip',
        'durableFence.run_a': { epoch: 2, seq: 5, at },
        'durableFence.run_b': { epoch: 3, seq: 'five', at },
        'durableFence.no_epoch': { at },
        'durableFence.no_time': { epoch: 1 },
        'durableFence.text': 'fence',
        'durableFence.null': null,
      })
    ).toEqual({ run_a: { epoch: 2, seq: 5, at }, run_b: { epoch: 3, at } });
    expect(durableFencesOf(undefined)).toEqual({});
  });
});
