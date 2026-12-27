import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createWebSearchTool, toPublishedAt, webSearch } from '../tools/web-search';
import { stalledResponse } from './helpers/stalled-response';
import { createToolContext } from './helpers/tool-context';

type Args = Parameters<typeof webSearch.execute>[0];

let requests: { url: URL; headers: unknown; body?: unknown }[];

function answer(respond: (init: RequestInit) => Response) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    requests.push({
      url: new URL(url),
      headers: init.headers,
      ...(init.body !== undefined && { body: JSON.parse(String(init.body)) }),
    });
    return respond(init);
  });
}

const search = (args: Partial<Args> = {}, signal?: AbortSignal) =>
  webSearch.execute({ query: 'q', ...args }, createToolContext(signal && { signal }));

beforeEach(() => {
  requests = [];
  for (const name of ['TAVILY_API_KEY', 'BRAVE_API_KEY', 'SERPER_API_KEY']) {
    vi.stubEnv(name, undefined);
  }
  vi.useFakeTimers({ now: new Date('2026-10-04T12:00:00Z'), toFake: ['Date'] });
  answer(() => Response.json({}));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('the provider of a web search', () => {
  it('is the first with a key, in the order Tavily, Brave, Serper', async () => {
    vi.stubEnv('SERPER_API_KEY', 's');
    expect(await search()).toMatchObject({ provider: 'serper', results: [] });
    vi.stubEnv('BRAVE_API_KEY', 'b');
    expect(await search()).toMatchObject({ provider: 'brave', results: [] });
    vi.stubEnv('TAVILY_API_KEY', 't');
    expect(await search()).toMatchObject({ provider: 'tavily', results: [] });
    expect(await search({ provider: 'serper' })).toMatchObject({ provider: 'serper' });
    expect(requests.map(({ url }) => url.hostname)).toEqual([
      'google.serper.dev',
      'api.search.brave.com',
      'api.tavily.com',
      'google.serper.dev',
    ]);
  });

  it('is the configured one with its key, before the environment', async () => {
    vi.stubEnv('TAVILY_API_KEY', 'env');
    vi.stubEnv('SERPER_API_KEY', 'env');
    const tool = createWebSearchTool({ provider: 'serper', apiKeys: { serper: 'option' } });
    expect(await tool.execute({ query: 'q' }, createToolContext())).toMatchObject({
      provider: 'serper',
    });
    expect(requests[0]?.headers).toMatchObject({ 'X-API-KEY': 'option' });
  });

  it('is never another one than asked for when its key is missing', async () => {
    expect(await search()).toEqual({
      error: expect.stringContaining('No search API key found'),
    });
    vi.stubEnv('TAVILY_API_KEY', 't');
    const missing = { error: expect.stringContaining('Set BRAVE_API_KEY') };
    expect(await search({ provider: 'brave' })).toEqual(missing);
    const tool = createWebSearchTool({ provider: 'brave' });
    expect(await tool.execute({ query: 'q' }, createToolContext())).toEqual(missing);
    expect(requests).toEqual([]);
  });

  it.each([
    ['tavily', 'Tavily'],
    ['brave', 'Brave Search'],
    ['serper', 'Serper'],
  ] as const)(
    'hands the refusal of %s, a stopped run and a failed network to the model',
    async (provider, name) => {
      for (const key of ['TAVILY_API_KEY', 'BRAVE_API_KEY', 'SERPER_API_KEY']) {
        vi.stubEnv(key, 'k');
      }
      answer(() => new Response('quota exceeded', { status: 429 }));
      expect(await search({ provider })).toEqual({
        error: `${name} API error: 429 quota exceeded`,
        query: 'q',
        provider,
      });

      const controller = new AbortController();
      answer((init) => {
        controller.abort();
        init.signal?.throwIfAborted();
        return Response.json({});
      });
      expect(await search({ provider }, controller.signal)).toMatchObject({
        error: `${name} search aborted`,
      });

      answer(() => {
        throw new TypeError('fetch failed');
      });
      expect(await search({ provider })).toMatchObject({ error: 'fetch failed' });
    }
  );
});

describe('web search with Tavily', () => {
  beforeEach(() => {
    vi.stubEnv('TAVILY_API_KEY', 'tavily-key');
  });

  it('sends a plain search with no filter in it, the key in a header', async () => {
    await search();
    expect(requests).toEqual([
      {
        url: new URL('https://api.tavily.com/search'),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tavily-key' },
        body: {
          query: 'q',
          max_results: 5,
          search_depth: 'basic',
          include_answer: false,
          topic: 'general',
          include_published_date: true,
        },
      },
    ]);
  });

  it('has a parameter of its own for every filter', async () => {
    await search({
      topic: 'news',
      recency: 'week',
      maxResults: 20,
      includeDomains: ['reuters.com', 'apnews.com'],
      excludeDomains: ['msn.com'],
    });
    await search({
      country: 'cz',
      language: 'CS',
      dateRange: { from: '2026-09-01', to: '2026-09-30' },
      includeRawContent: true,
      includeAnswer: true,
      searchDepth: 'fast',
    });
    expect(requests.map(({ body }) => body)).toEqual([
      {
        query: 'q',
        max_results: 20,
        search_depth: 'basic',
        include_answer: false,
        topic: 'news',
        include_published_date: true,
        filter_by_published_date: true,
        time_range: 'week',
        include_domains: ['reuters.com', 'apnews.com'],
        exclude_domains: ['msn.com'],
      },
      {
        query: 'q',
        max_results: 5,
        search_depth: 'fast',
        include_answer: true,
        topic: 'general',
        include_published_date: true,
        filter_by_published_date: true,
        start_date: '2026-09-01',
        end_date: '2026-09-30',
        country: 'czech republic',
        language: 'cs',
        include_raw_content: 'markdown',
      },
    ]);
  });

  it('gives results with a date and a text only where Tavily has them', async () => {
    const found = { title: 'T', url: 'https://reuters.com/a', content: 'c', score: 0.9 };
    answer(() =>
      Response.json({
        results: [
          {
            ...found,
            published_date: 'Fri, 03 Oct 2026 14:00:00 GMT',
            raw_content: '# Full page',
          },
          { ...found, published_date: null, raw_content: null },
        ],
        answer: 'In short',
      })
    );
    const result = { title: 'T', url: 'https://reuters.com/a', snippet: 'c', score: 0.9 };
    expect(await search()).toEqual({
      query: 'q',
      provider: 'tavily',
      results: [
        { ...result, publishedAt: '2026-10-03T14:00:00.000Z', content: '# Full page' },
        result,
      ],
      answer: 'In short',
    });
  });

  it('ends an open date range today, which may be the day it starts', async () => {
    await search({ dateRange: { from: '2026-10-04' } });
    expect(requests[0]?.body).toMatchObject({ start_date: '2026-10-04', end_date: '2026-10-04' });
  });

  it('refuses what it cannot do instead of dropping it', async () => {
    expect(await search({ page: 2 })).toEqual({
      error: expect.stringContaining('one page'),
      query: 'q',
      provider: 'tavily',
    });
    expect(await search({ topic: 'news', country: 'us' })).toMatchObject({
      error: expect.stringContaining('general'),
    });
    expect(await search({ country: 'aq' })).toMatchObject({
      error: expect.stringContaining('"aq"'),
    });
    expect(requests).toEqual([]);
  });
});

describe('web search with Brave', () => {
  beforeEach(() => {
    vi.stubEnv('BRAVE_API_KEY', 'brave-key');
  });

  it('sends a plain search with no filter in it, the key in a header', async () => {
    answer(() =>
      Response.json({ web: { results: [{ title: 'B', url: 'https://b.com', description: 'd' }] } })
    );
    expect(await search({ query: 'a & b' })).toEqual({
      query: 'a & b',
      provider: 'brave',
      results: [{ title: 'B', url: 'https://b.com', snippet: 'd' }],
    });
    expect(requests).toEqual([
      {
        url: new URL('https://api.search.brave.com/res/v1/web/search?q=a+%26+b&count=5'),
        headers: { Accept: 'application/json', 'X-Subscription-Token': 'brave-key' },
      },
    ]);
  });

  it('searches news with freshness and site operators', async () => {
    answer(() =>
      Response.json({
        results: [
          {
            title: 'B',
            url: 'https://apnews.com/b',
            description: 'd',
            page_age: '2026-10-04T10:30:00',
          },
        ],
      })
    );
    const result = await search({
      topic: 'news',
      recency: 'day',
      includeDomains: ['apnews.com', 'reuters.com'],
      excludeDomains: ['msn.com', 'aol.com'],
    });
    expect(requests[0]?.url.pathname).toBe('/res/v1/news/search');
    expect(Object.fromEntries(requests[0]?.url.searchParams ?? [])).toEqual({
      q: 'q (site:apnews.com OR site:reuters.com) -site:msn.com -site:aol.com',
      count: '5',
      freshness: 'pd',
    });
    expect(result).toMatchObject({
      query: 'q',
      results: [{ url: 'https://apnews.com/b', publishedAt: '2026-10-04T10:30:00.000Z' }],
    });
  });

  it('sends country, language, a date range and the offset of a page', async () => {
    await search({
      country: 'de',
      language: 'DE',
      dateRange: { from: '2026-09-01', to: '2026-09-30' },
      page: 3,
    });
    expect(Object.fromEntries(requests[0]?.url.searchParams ?? [])).toEqual({
      q: 'q',
      count: '5',
      offset: '2',
      freshness: '2026-09-01to2026-09-30',
      country: 'DE',
      search_lang: 'de',
    });
  });
});

describe('web search with Serper', () => {
  beforeEach(() => {
    vi.stubEnv('SERPER_API_KEY', 'serper-key');
  });

  it('sends a plain search with no filter in it, the key in a header', async () => {
    const found = { title: 'S', link: 'https://s.dev', snippet: 's' };
    answer(() =>
      Response.json({
        organic: [found, { ...found, date: 'Oct 1, 2026 UTC' }],
        answerBox: { answer: 'Direct answer', snippet: 'Long answer' },
      })
    );
    const result = { title: 'S', url: 'https://s.dev', snippet: 's' };
    expect(await search()).toEqual({
      query: 'q',
      provider: 'serper',
      results: [result, { ...result, publishedAt: '2026-10-01T00:00:00.000Z' }],
      answer: 'Direct answer',
    });
    expect(requests).toEqual([
      {
        url: new URL('https://google.serper.dev/search'),
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': 'serper-key' },
        body: { q: 'q', num: 5 },
      },
    ]);

    answer(() => Response.json({ answerBox: { snippet: 'Long answer' } }));
    expect(await search()).toMatchObject({ results: [], answer: 'Long answer' });
  });

  it('searches news with a time filter and dates counted from now', async () => {
    const found = { title: 'S', link: 'https://bbc.co.uk/s', snippet: 's' };
    answer(() =>
      Response.json({ news: [{ ...found, date: '3 hours ago', source: 'BBC' }, found] })
    );
    const result = { title: 'S', url: 'https://bbc.co.uk/s', snippet: 's' };
    expect(
      await search({ topic: 'news', recency: 'month', includeDomains: ['bbc.co.uk'] })
    ).toEqual({
      query: 'q',
      provider: 'serper',
      results: [{ ...result, source: 'BBC', publishedAt: '2026-10-04T09:00:00.000Z' }, result],
    });
    expect(requests).toMatchObject([
      {
        url: new URL('https://google.serper.dev/news'),
        body: { q: 'q site:bbc.co.uk', num: 5, tbs: 'qdr:m' },
      },
    ]);

    answer(() => Response.json({}));
    expect(await search({ topic: 'news' })).toMatchObject({ results: [] });
  });

  it('sends country, language, a date range and the page', async () => {
    await search({
      country: 'FR',
      language: 'FR',
      dateRange: { from: '2026-09-01', to: '2026-09-30' },
      page: 2,
    });
    expect(requests[0]?.body).toEqual({
      q: 'q',
      num: 5,
      page: 2,
      tbs: 'cdr:1,cd_min:9/1/2026,cd_max:9/30/2026',
      gl: 'fr',
      hl: 'fr',
    });
  });
});

describe('the arguments of a web search', () => {
  it('cannot ask for a recent period and a range, nor for a range that ends before it starts', async () => {
    vi.stubEnv('BRAVE_API_KEY', 'k');
    expect(await search({ recency: 'week', dateRange: { from: '2026-09-01' } })).toEqual({
      error: expect.stringContaining('not both'),
      query: 'q',
    });
    expect(await search({ dateRange: { from: '2026-09-30', to: '2026-09-01' } })).toEqual({
      error: expect.stringContaining('starts after it ends'),
      query: 'q',
    });
    expect(requests).toEqual([]);
  });

  it.each([
    [{ includeDomains: ['reuters.com', 'news.bbc.co.uk'] }, true],
    [{ includeDomains: ['https://reuters.com'] }, false],
    [{ includeDomains: ['reuters.com/world'] }, false],
    [{ excludeDomains: ['reuters.com OR site:x.com'] }, false],
    [{ excludeDomains: ['localhost'] }, false],
    [{ dateRange: { from: '2026-09-01' } }, true],
    [{ dateRange: { from: '2026-13-01' } }, false],
    [{ dateRange: { from: '1 Sep 2026' } }, false],
    [{ country: 'usa' }, false],
    [{ language: 'pt-br' }, true],
    [{ language: 'english' }, false],
  ])('%j pass: %s', (args, passes) => {
    expect(webSearch.parameters.safeParse({ query: 'q', ...args }).success).toBe(passes);
  });
});

describe('a web search whose answer stalls', () => {
  it.each(['tavily', 'brave', 'serper'] as const)('stops with the run: %s', async (provider) => {
    vi.stubEnv(`${provider.toUpperCase()}_API_KEY`, 'k');
    const controller = new AbortController();
    answer((init) => stalledResponse(init, () => controller.abort()));
    expect(await search({ provider }, controller.signal)).toMatchObject({
      error: expect.stringContaining('search aborted'),
    });
  });
});

describe('toPublishedAt', () => {
  const now = Date.parse('2026-10-04T12:00:00Z');

  it.each([
    ['2026-10-04T10:30', '2026-10-04T10:30:00.000Z'],
    [' 2026-10-04T10:30:00.250 ', '2026-10-04T10:30:00.250Z'],
    ['2026-10-04T10:30:00+02:00', '2026-10-04T08:30:00.000Z'],
    ['Fri, 03 Oct 2026 14:00:00 GMT', '2026-10-03T14:00:00.000Z'],
    ['12 Hours ago', '2026-10-04T00:00:00.000Z'],
    ['a day ago', '2026-10-03T12:00:00.000Z'],
    ['1 week ago', '2026-09-27T12:00:00.000Z'],
    ['updated 3 hours ago', undefined],
    ['3 hours ago today', undefined],
    ['recently', undefined],
    ['99999999999 years ago', undefined],
    [42, undefined],
  ])('reads %j as %j', (value, expected) => {
    expect(toPublishedAt(value, now)).toBe(expected);
  });
});
