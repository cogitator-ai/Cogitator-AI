import { afterEach, describe, it, expect, vi } from 'vitest';
import { LLMReranker, LLMRerankError } from '../rerankers/llm-reranker';
import { CohereReranker } from '../rerankers/cohere-reranker';
import type { RetrievalResult } from '@cogitator-ai/types';

const sampleResults: RetrievalResult[] = [
  { chunkId: 'c1', documentId: 'd1', content: 'TypeScript is a language', score: 0.8 },
  { chunkId: 'c2', documentId: 'd2', content: 'Python is popular', score: 0.7 },
  { chunkId: 'c3', documentId: 'd3', content: 'JavaScript runs in browsers', score: 0.6 },
];

describe('LLMReranker', () => {
  const scoresFor = (scores: number[]) =>
    JSON.stringify(scores.map((score, index) => ({ index, score })));

  it('asks for a score of every document and puts the best first', async () => {
    const prompts: string[] = [];
    const reranker = new LLMReranker({
      generateFn: async (prompt) => {
        prompts.push(prompt);
        return scoresFor([5, 2, 9]);
      },
    });

    const results = await reranker.rerank('JavaScript question', sampleResults);

    expect(results.map((r) => [r.chunkId, r.score])).toEqual([
      ['c3', 0.9],
      ['c1', 0.5],
      ['c2', 0.2],
    ]);
    expect(results[0]).toEqual({ ...sampleResults[2], score: 0.9 });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Query: JavaScript question');
    sampleResults.forEach((result, i) => {
      expect(prompts[0]).toContain(`[${i}] ${result.content}`);
    });
  });

  it('returns only the best topN', async () => {
    const reranker = new LLMReranker({ generateFn: async () => scoresFor([5, 2, 9]) });
    const results = await reranker.rerank('query', sampleResults, 2);
    expect(results.map((r) => r.chunkId)).toEqual(['c3', 'c1']);
  });

  it('puts documents the model gave no score for last', async () => {
    const reranker = new LLMReranker({
      generateFn: async () => '[{"index": 2, "score": 1}]',
    });
    const results = await reranker.rerank('query', sampleResults);
    expect(results.map((r) => [r.chunkId, r.score])).toEqual([
      ['c3', 0.1],
      ['c1', 0],
      ['c2', 0],
    ]);
  });

  it('shows the model fifty documents and keeps the rest after them', async () => {
    const many = Array.from({ length: 52 }, (_, i) => ({
      chunkId: `c${i}`,
      documentId: 'd',
      content: `text ${i}`,
      score: 1,
    }));
    let prompt = '';
    const reranker = new LLMReranker({
      generateFn: async (text) => {
        prompt = text;
        return scoresFor(Array.from({ length: 50 }, (_, i) => (i === 49 ? 10 : 1)));
      },
    });

    const results = await reranker.rerank('query', many);

    expect(prompt).toContain('[49] text 49');
    expect(prompt).not.toContain('text 50');
    expect(results).toHaveLength(52);
    expect(results[0]!.chunkId).toBe('c49');
    expect(results.slice(-2).map((r) => r.chunkId)).toEqual(['c50', 'c51']);
  });

  it.each([
    ['text around it', 'Sure:\n[{"index": 1, "score": 8}]\nHope it helps'],
    ['an example before it', '[{"index": 0, "score": 9}]\nFinal:\n[{"index": 1, "score": 8}]'],
    ['other brackets after it', '[{"index": 1, "score": 8}] as in [2] and [see above]'],
    [
      'entries it cannot use',
      '[null, 4, {"index": "0", "score": 9}, {"index": 0, "score": "9"}, ' +
        '{"index": 3, "score": 9}, {"index": -1, "score": 9}, {"index": 1, "score": 8}]',
    ],
  ])('reads the ranking from an answer with %s', async (_case, answer) => {
    const reranker = new LLMReranker({ generateFn: async () => answer, strict: true });
    const results = await reranker.rerank('query', sampleResults);
    expect(results.map((r) => [r.chunkId, r.score])).toEqual([
      ['c2', 0.8],
      ['c1', 0],
      ['c3', 0],
    ]);
  });

  describe('when the ranking cannot be used', () => {
    it('reports the failure to onError with the raw response, then keeps the retrieval order', async () => {
      const onError = vi.fn();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const reranker = new LLMReranker({ generateFn: async () => '', onError });

      const results = await reranker.rerank('query', sampleResults, 2);

      expect(results.map((r) => r.chunkId)).toEqual(['c1', 'c2']);
      expect(results.map((r) => r.score)).toEqual([0.8, 0.7]);
      expect(onError).toHaveBeenCalledTimes(1);
      const [error, context] = onError.mock.calls[0] as [LLMRerankError, unknown];
      expect(error).toBeInstanceOf(LLMRerankError);
      expect(error.message).toMatch(/empty response/);
      expect(context).toEqual({ query: 'query', response: '' });
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('passes a generateFn failure to onError as the cause', async () => {
      const onError = vi.fn();
      const cause = new Error('LLM down');
      const reranker = new LLMReranker({ generateFn: () => Promise.reject(cause), onError });

      await reranker.rerank('query', sampleResults);

      const [error, context] = onError.mock.calls[0] as [LLMRerankError, unknown];
      expect(error.cause).toBe(cause);
      expect(context).toEqual({ query: 'query', response: undefined });
    });

    it('treats a missing answer like an empty one', async () => {
      const onError = vi.fn();
      const generateFn = vi.fn().mockResolvedValue(undefined);
      const reranker = new LLMReranker({ generateFn, onError });

      await reranker.rerank('query', sampleResults);

      expect((onError.mock.calls[0] as [LLMRerankError])[0].message).toMatch(/empty response/);
    });

    it('throws in strict mode instead of falling back', async () => {
      const reranker = new LLMReranker({
        generateFn: async () => 'The most relevant is the first one.',
        strict: true,
      });

      const failure = reranker.rerank('query', sampleResults);

      await expect(failure).rejects.toBeInstanceOf(LLMRerankError);
      await expect(failure).rejects.toMatchObject({
        response: 'The most relevant is the first one.',
      });
    });

    it('still warns on the console by default', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const reranker = new LLMReranker({ generateFn: async () => 'no ranking here' });

      const results = await reranker.rerank('query', sampleResults);

      expect(results.map((r) => r.chunkId)).toEqual(['c1', 'c2', 'c3']);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });
  });

  it('asks nothing about no results', async () => {
    const reranker = new LLMReranker({ generateFn: async () => 'unexpected', strict: true });
    expect(await reranker.rerank('query', [])).toEqual([]);
  });

  it('clamps scores to [0, 1] range', async () => {
    const reranker = new LLMReranker({ generateFn: async () => scoresFor([15, -3, 5]) });
    const results = await reranker.rerank('query', sampleResults);
    expect(results.map((r) => r.score)).toEqual([1, 0.5, 0]);
  });
});

describe('CohereReranker', () => {
  const requests: { url: string; init: RequestInit }[] = [];
  const answers = (body: unknown, status = 200) => {
    requests.length = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return new Response(JSON.stringify(body), { status });
    });
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the documents to the rerank API and returns them in its order', async () => {
    answers({
      results: [
        { index: 2, relevance_score: 0.95 },
        { index: 0, relevance_score: 0.8 },
        { index: 1, relevance_score: 0.3 },
      ],
    });

    const results = await new CohereReranker({ apiKey: 'test-key' }).rerank(
      'query',
      sampleResults,
      2
    );

    expect(results).toEqual([
      { ...sampleResults[2], score: 0.95 },
      { ...sampleResults[0], score: 0.8 },
    ]);
    expect(requests).toHaveLength(1);
    const { url, init } = requests[0]!;
    expect(url).toBe('https://api.cohere.com/v2/rerank');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-key',
    });
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'rerank-v3.5',
      query: 'query',
      documents: sampleResults.map((r) => r.content),
      top_n: 2,
    });
  });

  it('asks for a score of every document of the chosen model without topN', async () => {
    answers({ results: [] });
    await new CohereReranker({ apiKey: 'k', model: 'rerank-v4' }).rerank('query', sampleResults);
    expect(JSON.parse(String(requests[0]!.init.body))).toMatchObject({
      model: 'rerank-v4',
      top_n: 3,
    });
  });

  it('asks nothing about no results', async () => {
    answers({ results: [] });
    expect(await new CohereReranker({ apiKey: 'test-key' }).rerank('query', [])).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('drops documents it did not send', async () => {
    answers({
      results: [
        { index: 0, relevance_score: 0.9 },
        { index: 3, relevance_score: 0.8 },
        { index: -1, relevance_score: 0.7 },
      ],
    });
    const results = await new CohereReranker({ apiKey: 'test-key' }).rerank('query', sampleResults);
    expect(results.map((r) => r.chunkId)).toEqual(['c1']);
  });

  it.each([
    [401, { message: 'invalid api token' }, /401.*invalid api token/],
    [200, { message: 'no results here' }, /missing results/],
  ])('fails on an answer without a ranking (%i)', async (status, body, message) => {
    answers(body, status);
    await expect(
      new CohereReranker({ apiKey: 'test-key' }).rerank('query', sampleResults)
    ).rejects.toThrow(message);
  });
});
