import { describe, it, expect } from 'vitest';
import type { SearchResult } from '@cogitator-ai/types';
import { reciprocalRankFusion, fuseSearchResults } from '../search/rrf';

function makeResult(id: string, score: number, content = `content-${id}`): SearchResult {
  return { id, sourceId: id, sourceType: 'document', content, score };
}

describe('reciprocalRankFusion', () => {
  it('sums weight / (60 + position) over the lists an item is in', () => {
    const scores = reciprocalRankFusion(
      [
        [{ id: 'a' }, { id: 'b' }],
        [{ id: 'b' }, { id: 'c' }],
      ],
      [0.5]
    );

    expect(scores.size).toBe(3);
    expect(scores.get('a')).toBeCloseTo(0.5 / 61, 10);
    expect(scores.get('b')).toBeCloseTo(0.5 / 62 + 1 / 61, 10);
    expect(scores.get('c')).toBeCloseTo(1 / 62, 10);
  });

  it('counts an item listed twice in one list once, at its best position', () => {
    const scores = reciprocalRankFusion([[{ id: 'a' }, { id: 'a' }]], [1], { k: 10 });

    expect(scores.get('a')).toBeCloseTo(1 / 11, 10);
  });
});

describe('fuseSearchResults', () => {
  it('orders by fused score and keeps the score of each search', () => {
    const fused = fuseSearchResults(
      [makeResult('vector', 0.9), makeResult('both', 0.8, 'from vector')],
      [makeResult('keyword', 5), makeResult('both', 3, 'from keyword')],
      { vector: 0.6, bm25: 0.4 }
    );

    expect(fused).toEqual([
      {
        ...makeResult('both', expect.closeTo(1 / 62, 10), 'from vector'),
        vectorScore: 0.8,
        keywordScore: 3,
      },
      {
        ...makeResult('vector', expect.closeTo(0.6 / 61, 10)),
        vectorScore: 0.9,
        keywordScore: undefined,
      },
      {
        ...makeResult('keyword', expect.closeTo(0.4 / 61, 10)),
        vectorScore: undefined,
        keywordScore: 5,
      },
    ]);
  });

  it('takes a custom k', () => {
    const [only] = fuseSearchResults([makeResult('a', 1)], [], { vector: 1, bm25: 0 }, { k: 1 });

    expect(only.score).toBeCloseTo(0.5, 10);
  });
});
