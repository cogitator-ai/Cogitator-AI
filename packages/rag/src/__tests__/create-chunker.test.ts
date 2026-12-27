import { describe, it, expect } from 'vitest';
import { createChunker } from '../chunkers/create-chunker';

describe('createChunker', () => {
  const contents = async (strategy: 'fixed' | 'recursive', separators?: string[]) =>
    (
      await createChunker({ strategy, chunkSize: 5, chunkOverlap: 0, separators }).chunk(
        'a b-cdefg',
        'doc-1'
      )
    ).map((chunk) => chunk.content);

  it('makes the chunker of the strategy, with its separators', async () => {
    expect(await contents('fixed')).toEqual(['a b-c', 'defg']);
    expect(await contents('recursive')).toEqual(['a', 'b-cde', 'fg']);
    expect(await contents('recursive', ['-'])).toEqual(['a b-', 'cdefg']);
  });

  it('limits the chunks of the semantic strategy to chunkSize', async () => {
    const service = {
      embed: async () => [1],
      embedBatch: async (texts: string[]) => texts.map(() => [1]),
      dimensions: 1,
      model: 'test',
    };
    const chunker = createChunker(
      { strategy: 'semantic', chunkSize: 12, chunkOverlap: 0 },
      service
    );

    const chunks = await chunker.chunk('One is here. Two is here.', 'doc-1');

    expect(chunks.map((chunk) => chunk.content)).toEqual(['One is here.', 'Two is here.']);
  });

  it('throws for semantic without embeddingService', () => {
    expect(() => createChunker({ strategy: 'semantic', chunkSize: 100, chunkOverlap: 0 })).toThrow(
      'embeddingService'
    );
  });
});
