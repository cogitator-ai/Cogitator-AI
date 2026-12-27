import { describe, it, expect } from 'vitest';
import type { DocumentChunk } from '@cogitator-ai/types';
import { FixedSizeChunker } from '../chunkers/fixed-chunker';
import { RecursiveChunker } from '../chunkers/recursive-chunker';
import { SemanticChunker, type SemanticChunkerOptions } from '../chunkers/semantic-chunker';

const spans = (chunks: DocumentChunk[]) =>
  chunks.map((chunk) => [chunk.content, chunk.startOffset, chunk.endOffset]);

describe('FixedSizeChunker', () => {
  it('cuts text into overlapping chunks with their ids, order and offsets', () => {
    const chunker = new FixedSizeChunker({ chunkSize: 10, chunkOverlap: 3 });

    const chunks = chunker.chunk('abcdefghijklmnopqrstuvwxyz', 'doc-1');

    expect(spans(chunks)).toEqual([
      ['abcdefghij', 0, 10],
      ['hijklmnopq', 7, 17],
      ['opqrstuvwx', 14, 24],
      ['vwxyz', 21, 26],
    ]);
    expect(chunks.map((chunk) => [chunk.id, chunk.documentId, chunk.order])).toEqual([
      ['doc-1:0', 'doc-1', 0],
      ['doc-1:1', 'doc-1', 1],
      ['doc-1:2', 'doc-1', 2],
      ['doc-1:3', 'doc-1', 3],
    ]);
  });

  it('adds no chunk that only repeats the overlap of the last one', () => {
    const chunker = new FixedSizeChunker({ chunkSize: 10, chunkOverlap: 3 });
    expect(spans(chunker.chunk('abcdefghij', 'doc-1'))).toEqual([['abcdefghij', 0, 10]]);
  });

  it('keeps characters of two code units whole', () => {
    const cut = (chunkSize: number, chunkOverlap: number) =>
      spans(new FixedSizeChunker({ chunkSize, chunkOverlap }).chunk('ab😀cd😀', 'doc-1'));

    expect(cut(3, 0)).toEqual([
      ['ab', 0, 2],
      ['😀c', 2, 5],
      ['d😀', 5, 8],
    ]);
    expect(cut(5, 2)).toEqual([
      ['ab😀c', 0, 5],
      ['😀cd', 2, 6],
      ['cd😀', 4, 8],
    ]);
    expect(cut(1, 0).map(([content]) => content)).toEqual(['a', 'b', '😀', 'c', 'd', '😀']);
    expect(cut(2, 1).map(([content]) => content)).toEqual(['ab', 'b', '😀', 'cd', 'd', '😀']);
  });

  it('returns no chunks for an empty text', () => {
    expect(new FixedSizeChunker({ chunkSize: 10, chunkOverlap: 0 }).chunk('', 'doc-1')).toEqual([]);
  });
});

describe.each([
  ['FixedSizeChunker', FixedSizeChunker],
  ['RecursiveChunker', RecursiveChunker],
])('%s options', (_name, Chunker) => {
  it.each([
    [{ chunkSize: 0, chunkOverlap: 0 }, 'chunkSize must be a positive number'],
    [{ chunkSize: 10, chunkOverlap: -1 }, 'chunkOverlap must be non-negative'],
    [{ chunkSize: 10, chunkOverlap: 10 }, 'chunkOverlap must be less than chunkSize'],
  ])('refuses %j', (options, message) => {
    expect(() => new Chunker(options)).toThrow(message);
  });
});

describe('fingerprints, which tell an ingest that the same text would give other chunks', () => {
  const service = (model: string, dimensions = 2) => ({
    model,
    dimensions,
    embed: async () => [1, 0],
    embedBatch: async (texts: string[]) => texts.map(() => [1, 0]),
  });
  const semantic = (options: Partial<SemanticChunkerOptions> = {}) =>
    new SemanticChunker({ embeddingService: service('small'), ...options });

  it('differ with every setting that changes the chunks', () => {
    const chunkers = () => [
      new FixedSizeChunker({ chunkSize: 100, chunkOverlap: 0 }),
      new FixedSizeChunker({ chunkSize: 200, chunkOverlap: 0 }),
      new FixedSizeChunker({ chunkSize: 100, chunkOverlap: 10 }),
      new RecursiveChunker({ chunkSize: 100, chunkOverlap: 0 }),
      new RecursiveChunker({ chunkSize: 200, chunkOverlap: 0 }),
      new RecursiveChunker({ chunkSize: 100, chunkOverlap: 10 }),
      new RecursiveChunker({ chunkSize: 100, chunkOverlap: 0, separators: ['---'] }),
      semantic(),
      semantic({ breakpointThreshold: 0.7 }),
      semantic({ minChunkSize: 10 }),
      semantic({ maxChunkSize: 500 }),
      semantic({ embeddingService: service('large') }),
      semantic({ embeddingService: service('small', 3) }),
    ];

    const fingerprints = chunkers().map((chunker) => chunker.fingerprint);

    expect(new Set(fingerprints).size).toBe(fingerprints.length);
    expect(chunkers().map((chunker) => chunker.fingerprint)).toEqual(fingerprints);
  });
});
