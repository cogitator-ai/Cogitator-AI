import { beforeEach, describe, expect, it } from 'vitest';
import { createWebScrapeTool } from '../tools/web-scrape';
import { createToolContext } from './helpers/tool-context';

describe('web_scrape with a robots checker', () => {
  let asked: string[];
  let fetched: [string, RequestInit | undefined][];
  let pages: Record<string, Response>;

  const robots = {
    allows: async (url: string) => {
      asked.push(url);
      return !new URL(url).pathname.startsWith('/private');
    },
  };
  const scrape = createWebScrapeTool({
    userAgent: 'NewsBot/1.0',
    robots,
    fetch: async (input, init) => {
      const url = String(input);
      fetched.push([url, init]);
      return pages[url] ?? new Response('', { status: 404 });
    },
  });
  const run = (url: string) => scrape.execute({ url }, createToolContext());

  const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html' } });
  const moved = (location: string, status = 302) =>
    new Response(null, { status, headers: { location } });

  beforeEach(() => {
    asked = [];
    fetched = [];
    pages = {};
  });

  it('refuses a disallowed page without fetching it', async () => {
    expect(await run('https://site.test/private/a')).toEqual({
      error: 'robots.txt does not allow fetching https://site.test/private/a',
      url: 'https://site.test/private/a',
    });
    expect(fetched).toEqual([]);
  });

  it('follows redirects itself, as its own bot, and asks about every page', async () => {
    pages = {
      'https://site.test/1': moved('/2', 301),
      'https://site.test/2': moved('https://other.test/3'),
      'https://other.test/3': html('<p>Moved news</p>'),
    };
    expect(await run('https://site.test/1')).toMatchObject({ content: 'Moved news' });
    expect(asked).toEqual(Object.keys(pages));
    expect(fetched.map(([url]) => url)).toEqual(Object.keys(pages));
    for (const [, init] of fetched) {
      expect(init).toMatchObject({
        redirect: 'manual',
        headers: { 'User-Agent': 'NewsBot/1.0' },
      });
    }
  });

  it('stops at a redirect to a disallowed page', async () => {
    pages = { 'https://site.test/moved': moved('/private/b') };
    expect(await run('https://site.test/moved')).toEqual({
      error: 'robots.txt does not allow fetching https://site.test/private/b',
      url: 'https://site.test/moved',
    });
    expect(fetched).toHaveLength(1);
  });

  it('gives up after five redirects', async () => {
    for (let hop = 0; hop < 6; hop++) {
      pages[`https://site.test/${hop}`] = moved(`/${hop + 1}`);
    }
    pages['https://site.test/6'] = html('<p>The end</p>');
    expect(await run('https://site.test/1')).toMatchObject({ content: 'The end' });
    expect(await run('https://site.test/0')).toEqual({
      error: 'Too many redirects (max 5)',
      url: 'https://site.test/0',
    });
  });

  it('reads no robots.txt of a private host', async () => {
    const guarded = createWebScrapeTool({ robots });
    expect(await guarded.execute({ url: 'http://127.0.0.1:1/' }, createToolContext())).toEqual({
      error: expect.stringContaining('Refused to reach'),
      url: 'http://127.0.0.1:1/',
    });
    expect(asked).toEqual([]);
  });
});
