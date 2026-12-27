import { describe, it, expect } from 'vitest';
import { RAGPipelineConfigSchema, type RAGPipelineConfigInput } from '../schema';

const chunking = { strategy: 'fixed', chunkSize: 256 } as const;

describe('RAGPipelineConfigSchema', () => {
  it('fills in the documented defaults', () => {
    expect(RAGPipelineConfigSchema.parse({ chunking })).toEqual({
      chunking: { strategy: 'fixed', chunkSize: 256, chunkOverlap: 0 },
      retrieval: { strategy: 'similarity', topK: 10, threshold: 0 },
    });
  });

  it.each<[string, Partial<RAGPipelineConfigInput>, string]>([
    [
      'an overlap as long as a chunk',
      { chunking: { ...chunking, chunkOverlap: 256 } },
      'chunking.chunkOverlap',
    ],
    ['mmr without mmrLambda', { retrieval: { strategy: 'mmr' } }, 'retrieval.mmrLambda'],
    [
      'multi-query without multiQueryCount',
      { retrieval: { strategy: 'multi-query' } },
      'retrieval.multiQueryCount',
    ],
    ['a threshold above 1', { retrieval: { threshold: 1.5 } }, 'retrieval.threshold'],
    ['an empty namespace', { namespace: '' }, 'namespace'],
  ])('refuses %s, naming the setting', (_case, config, path) => {
    const result = RAGPipelineConfigSchema.safeParse({ chunking, ...config });
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual([path]);
  });
});
