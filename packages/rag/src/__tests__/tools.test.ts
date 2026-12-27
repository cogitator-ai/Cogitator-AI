import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RetrievalResult } from '@cogitator-ai/types';
import { createSearchTool, createIngestTool, ragTools } from '../tools';
import type { RAGPipeline } from '../rag-pipeline';

const ingest = vi.fn<RAGPipeline['ingest']>();
const query = vi.fn<RAGPipeline['query']>();
const pipeline = { ingest, query } as unknown as RAGPipeline;

beforeEach(() => {
  ingest.mockReset();
  query.mockReset();
});

describe('createSearchTool', () => {
  it('searches with the limit and threshold of the model and reports what it found', async () => {
    const results: RetrievalResult[] = [
      { chunkId: 'c1', documentId: 'd1', content: 'hello', score: 0.9 },
    ];
    query.mockResolvedValue(results);

    const response = await createSearchTool(pipeline).execute({
      query: 'hello',
      limit: 5,
      threshold: 0.7,
    });

    expect(query).toHaveBeenCalledWith('hello', { topK: 5, threshold: 0.7 });
    expect(response).toEqual({ success: true, query: 'hello', results, count: 1 });
  });

  it('answers a failed search with its error', async () => {
    query.mockRejectedValue(new Error('connection lost'));
    expect(await createSearchTool(pipeline).execute({ query: 'test' })).toEqual({
      success: false,
      error: 'connection lost',
    });
  });

  it('refuses arguments that do not fit its schema without searching', async () => {
    expect(await createSearchTool(pipeline).execute({ query: '', limit: -1 })).toMatchObject({
      success: false,
    });
    expect(query).not.toHaveBeenCalled();
  });
});

describe('createIngestTool', () => {
  it('ingests the source and reports what changed', async () => {
    ingest.mockResolvedValue({ documents: 3, chunks: 15, unchanged: 1 });

    const response = await createIngestTool(pipeline).execute({ source: '/data/docs' });

    expect(ingest).toHaveBeenCalledWith('/data/docs');
    expect(response).toEqual({
      success: true,
      source: '/data/docs',
      documents: 3,
      chunks: 15,
      unchanged: 1,
    });
  });
});

describe('ragTools', () => {
  it('gives the search tool and an ingest tool with the restrictions passed in', async () => {
    const [search, restricted] = ragTools(pipeline, { allowUrls: false });

    expect([search.name, restricted.name]).toEqual(['rag_search', 'rag_ingest']);
    expect(await restricted.execute({ source: 'https://example.com' })).toMatchObject({
      success: false,
    });
    expect(ingest).not.toHaveBeenCalled();
  });
});
