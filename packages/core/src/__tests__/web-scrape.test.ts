import { getEventListeners } from 'node:events';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createWebScrapeTool, type ScrapeResult } from '../tools/web-scrape';
import { createToolContext } from './helpers/tool-context';

type Args = Parameters<ReturnType<typeof createWebScrapeTool>['execute']>[0];

const URL_OF_PAGE = 'https://example.com/docs/page';

const page = (html: string, contentType = 'text/html; charset=utf-8') =>
  new Response(html, { headers: { 'content-type': contentType } });

const answer = (response: Response, args: Partial<Args> = {}) =>
  createWebScrapeTool({ fetch: async () => response }).execute(
    { url: URL_OF_PAGE, ...args },
    createToolContext()
  );

async function scrape(html: string, args: Partial<Args> = {}): Promise<ScrapeResult> {
  const result = await answer(page(html), args);
  if ('error' in result) throw new Error(result.error);
  return result;
}

/** The content with each run of whitespace as one space */
const wordsOf = async (html: string, args: Partial<Args> = {}) =>
  (await scrape(html, args)).content.replace(/\s+/g, ' ');

afterEach(() => {
  vi.useRealTimers();
});

describe('web_scrape', () => {
  it('returns the text of a page with its title', async () => {
    const html = `<!doctype html><html><head><title>Test
      &amp; page</title></head><body><h1>Hello</h1><p>A <b>test</b>.</p></body></html>`;
    const result = await scrape(html);
    expect(result).toEqual({
      url: URL_OF_PAGE,
      title: 'Test & page',
      content: expect.any(String),
      format: 'text',
      length: result.content.length,
      truncated: false,
    });
    expect(result.content).toMatch(/Hello\s+A\s+test\s+\.$/);
  });

  it('keeps words apart by one space', async () => {
    expect((await scrape('<p>a \n\t b<nav>x</nav>c</p>')).content).toBe('a b c');
  });

  it('puts blocks on lines of their own', async () => {
    const html = `<h1>Prices</h1><p>From
      today</p>Tea:<ul><li>green</li><li>black</li></ul>
      <table><tr><td>1</td><td>2</td></tr><tr><td>3</td></tr></table>so<br>on`;
    expect((await scrape(html)).content).toBe(
      'Prices\n\nFrom today\n\nTea:\ngreen\nblack\n\n1 2\n3\n\nso\non'
    );
  });

  it.each([
    ['its headers', '', 'text/html; charset="windows-1251"'],
    ['a meta tag', '<meta charset=windows-1251>', 'text/html'],
    [
      'the older meta tag',
      '<meta http-equiv="Content-Type" content="text/html; charset=windows-1251">',
      'text/html',
    ],
  ])('reads a page in the charset of %s', async (_where, meta, type) => {
    const bytes = [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2];
    const body = Buffer.concat([Buffer.from(meta), Buffer.from(bytes)]);
    const response = new Response(body, { headers: { 'content-type': type } });
    expect(await answer(response)).toMatchObject({ content: 'Привет' });
  });

  it('reads a page of a charset nobody knows as UTF-8', async () => {
    expect(await answer(page('é', 'text/html; charset=nope'))).toMatchObject({ content: 'é' });
  });

  it('resolves links from where a redirect led', async () => {
    const response = page('<a href="next">Next</a><img src="a.png">');
    Object.defineProperty(response, 'url', { value: 'https://example.com/new/place/' });
    expect(await answer(response, { includeLinks: true, includeImages: true })).toMatchObject({
      url: URL_OF_PAGE,
      links: [{ href: 'https://example.com/new/place/next' }],
      images: [{ src: 'https://example.com/new/place/a.png' }],
    });
  });

  it('downloads no more than 10 MB of a page', async () => {
    const piece = new Uint8Array(1024 * 1024).fill(97);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        sent++;
        controller.enqueue(piece);
      },
    });
    const response = new Response(endless, { headers: { 'content-type': 'text/html' } });
    expect(await answer(response)).toMatchObject({ truncated: true, length: 50_000 });
    expect(sent).toBeLessThan(14);
  });

  it('takes the first heading for the title of a page without one', async () => {
    expect((await scrape('<h1>Main <i>Heading</i></h1><h1>Second</h1>')).title).toBe(
      'Main Heading'
    );
    expect((await scrape('<p>No title</p>')).title).toBe('');
  });

  it('asks as a bot for HTML', async () => {
    const requests: [unknown, RequestInit | undefined][] = [];
    const tool = createWebScrapeTool({
      fetch: async (url, init) => {
        requests.push([url, init]);
        return page('x');
      },
    });
    await tool.execute({ url: URL_OF_PAGE }, createToolContext());
    expect(requests).toEqual([
      [
        URL_OF_PAGE,
        expect.objectContaining({
          headers: {
            'User-Agent': expect.stringContaining('CogitatorBot'),
            Accept: expect.stringContaining('text/html'),
          },
          redirect: 'follow',
        }),
      ],
    ]);
  });

  it.each([
    ['headings', '<h1>One</h1><h3>Three</h3>x', '# One\n\n### Three\n\nx'],
    ['emphasis', '<strong>a</strong> <b>b</b> <em>c</em> <i>d</i>', '**a** **b** *c* *d*'],
    ['code', 'run <code>npm test</code>', 'run `npm test`'],
    ['lists', '<ul><li>one</li><li>two</li></ul>', '- one\n- two'],
    ['blocks', '<p>a</p><div>b</div>c<br>d', 'a\n\nb\nc\nd'],
    [
      'tables',
      '<table><tr><th>Item</th><th>Price</th></tr><tr><td>Tea</td><td>2</td></tr></table>',
      'Item | Price\nTea | 2',
    ],
    ['long gaps', '<p>a</p>\n\n\n<p>b</p>', 'a\n\nb'],
    ['a link over two lines', '<a href="/docs">Read\n  the docs</a>', '[Read the docs](/docs)'],
    ['a link without text', 'a <a href="/"><img src="l.png"></a>b', 'a b'],
    ['an anchor without a target', '<a name="top">Top</a>', 'Top'],
    ['a link in a link', '<a href="/a">a<a href="/b">b</a>', '[a](/a)[b](/b)'],
    ['a link that never ends', '<a href="/a">a', '[a](/a)'],
  ])('writes %s as markdown', async (_what, html, markdown) => {
    expect((await scrape(html, { format: 'markdown' })).content).toBe(markdown);
  });

  it('returns the HTML as it is when asked to', async () => {
    const html = '<h1>Heading</h1><script>x</script>';
    expect(await scrape(html, { format: 'html' })).toMatchObject({ content: html, format: 'html' });
  });

  it('cuts the content at maxLength, 50,000 characters by default', async () => {
    const html = 'A'.repeat(50_001);
    expect(await scrape(html)).toMatchObject({ length: 50_000, truncated: true });
    expect(await scrape(html, { maxLength: 50_001 })).toMatchObject({
      length: 50_001,
      truncated: false,
    });
    expect((await scrape(html, { maxLength: 500 })).content).toBe('A'.repeat(500));
  });

  describe('what a reader does not see', () => {
    it.each([
      ['script', '<script>alert(1)</script>'],
      ['style', '<STYLE>p { color: red }</STYLE>'],
      ['navigation', '<nav>Home</nav><footer>Imprint</footer><nav>Up</nav><aside>More</aside>'],
      ['a template', '<template>t</template><noscript>n</noscript>'],
      ['a comment', '<!-- hidden <p>x</p> -->'],
      ['markup inside a script', '<script>if (a<b) { x = "</p>" }</script>'],
      ['a script closed oddly', '<script>alert(1)</script ><style >x{}</style foo="bar">'],
      ['elements inside', '<nav><ul><li>x</li></ul></nav>'],
    ])('leaves %s out', async (_what, hidden) => {
      const html = `<p>Start</p>${hidden}<p>End</p>`;
      expect(await wordsOf(html)).toBe('Start End');
      expect(await wordsOf(html, { format: 'markdown' })).toBe('Start End');
    });

    it('is the header too in text, not in markdown', async () => {
      const html = '<header>Site</header> <p>Page</p>';
      expect(await wordsOf(html)).toBe('Page');
      expect(await wordsOf(html, { format: 'markdown' })).toBe('Site Page');
    });

    it('is a script that never ends, as in a browser', async () => {
      expect(await wordsOf('<p>Visible</p><script>var a = 1; <p>b</p>')).toBe('Visible');
    });
  });

  describe('markup read the way a browser reads it', () => {
    it.each([
      ['entities', '&amp; &lt; &gt; &quot; &#39;&nbsp;x', '& < > " \' x'],
      ['an escaped entity, once', 'Write &amp;lt;b&amp;gt;', 'Write &lt;b&gt;'],
      ['a bare <', 'if a < b and c > d', 'if a < b and c > d'],
      ['a > in quotes', '<p title="x > y">Titled</p><p title = \'>\'>b</p>', 'Titled b'],
      ['a tag broken by a tag', '<scr<script>x</script>ipt>alert(1)</script>', 'x ipt>alert(1)'],
      ['a comment that never ends', 'a<!-- b>c', 'a c'],
      ['a tag cut off at the end', 'a<p class="x', 'a<p class="x'],
    ])('%s', async (_what, html, text) => {
      expect(await wordsOf(html)).toBe(text);
    });
  });

  /**
   * Over a megabyte of each takes a linear parser a fraction of a second and a quadratic one from
   * five seconds to many minutes. CPU time and not the clock, so other workers do not count.
   */
  it.each([
    ['unclosed tags', '<a'],
    ['unterminated quotes', '<a title="x '],
    ['unterminated comments', '<!-- x>'],
    ['headings and links that never end', '<h1><a href="x">'],
    ['scripts that never end', '<script>'],
    ['many small elements to leave out', '<nav></nav>'],
    ['broken tags around scripts', '<scr<script>x</script>ipt>'],
  ])('reads a page of %s in linear time', async (_what, piece) => {
    const html = piece.repeat(1_200_000 / piece.length);
    const started = process.cpuUsage();
    const extras = { includeLinks: true, includeImages: true };
    await scrape(html, extras);
    await scrape(html, { ...extras, format: 'markdown' });
    const { user, system } = process.cpuUsage(started);
    expect((user + system) / 1000).toBeLessThan(3000);
  });

  describe('selector', () => {
    const html = `<nav>Menu</nav>
      <div class="box main-content">First <div>inner</div> end</div>
      <div class="main-content">Second</div>
      <div id="target">By id</div>
      <Article><h2>Title</h2><p>One</p><a href="/a">a</a></Article>
      <p>Two</p><aside>Side</aside>`;

    it.each([
      ['.main-content', 'First inner end'],
      ['#target', 'By id'],
      ['article', 'Title One a'],
      ['ARTICLE', 'Title One a'],
      ['p', 'One Two'],
    ])('%s picks its element', async (selector, content) => {
      expect(await wordsOf(html, { selector })).toBe(content);
    });

    it('takes a class for text, not for a pattern', async () => {
      const odd = '<div class="myXclass">no</div><div class="my.class$x">yes</div>';
      expect(await wordsOf(odd, { selector: '.my.class$x' })).toBe('yes');
    });

    it('takes the rest of the page for an element that never ends', async () => {
      expect(await wordsOf('<p>a</p><main>b<p>c</p>', { selector: 'main' })).toBe('b c');
      expect(await wordsOf('<p>a</p><p>b', { selector: 'p' })).toBe('a b');
    });

    it('limits the links to the element', async () => {
      const { links } = await scrape(`<a href="/out">out</a>${html}`, {
        selector: 'article',
        includeLinks: true,
      });
      expect(links).toEqual([{ text: 'a', href: 'https://example.com/a' }]);
    });

    it.each(['.missing', 'span', '#Target', 'div.test+p'])(
      'says when %s picks nothing',
      async (selector) => {
        expect(await answer(page(html), { selector })).toEqual({
          error: `Selector "${selector}" not found on page`,
          url: URL_OF_PAGE,
        });
      }
    );
  });

  it('lists links once each, resolved, without those that run code or go nowhere', async () => {
    const { links } = await scrape(
      `<a href="https://a.test/1">One</a> <a href="https://a.test/1">Again</a>
       <a href="/two">Two <b>words</b></a> <a href='three'>Three</a> <a href=four>Four</a>
       <a href="#part">Part</a> <a href="/icon"><img src="i.png"></a> <a>None</a>
       <a href="JavaScript:alert(1)">JS</a> <a href=" vbscript:x">VB</a>
       <a href="data:text/html,<b>x</b>">Data</a> <a href="https://[bad">Bad</a>
       <a href="mailto:team@example.com">Mail</a>`,
      { includeLinks: true }
    );
    expect(links).toEqual([
      { text: 'One', href: 'https://a.test/1' },
      { text: 'Two words', href: 'https://example.com/two' },
      { text: 'Three', href: 'https://example.com/docs/three' },
      { text: 'Four', href: 'https://example.com/docs/four' },
      { text: 'Mail', href: 'mailto:team@example.com' },
    ]);
  });

  it('lists images once each, resolved, without inline ones', async () => {
    const { images } = await scrape(
      `<img src="https://a.test/1.jpg" alt="One &amp; only"><img src="/2.png">
       <img src="/2.png" alt="again"><img alt="no source"><img src="DATA:image/gif;base64,x">`,
      { includeImages: true }
    );
    expect(images).toEqual([
      { src: 'https://a.test/1.jpg', alt: expect.stringContaining('One') },
      { src: 'https://example.com/2.png', alt: '' },
    ]);
  });

  it('lists no more than 50 links and 20 images', async () => {
    const html = Array.from({ length: 60 }, (_, n) => `<a href="/${n}">${n}</a><img src="/${n}">`);
    const { links, images } = await scrape(html.join(''), {
      includeLinks: true,
      includeImages: true,
    });
    expect(links).toHaveLength(50);
    expect(images).toHaveLength(20);
  });

  it('leaves nothing on the signal of a run that goes on', async () => {
    const { signal } = new AbortController();
    const tool = createWebScrapeTool({ fetch: async () => page('x') });
    const result = await tool.execute({ url: URL_OF_PAGE }, createToolContext({ signal }));
    expect(result).toMatchObject({ content: 'x' });
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });

  describe('failures', () => {
    it('are the status, or the type of what is no page', async () => {
      expect(await answer(new Response('', { status: 404, statusText: 'Not Found' }))).toEqual({
        error: 'HTTP 404: Not Found',
        url: URL_OF_PAGE,
      });
      expect(await answer(page('{}', 'application/json'))).toMatchObject({
        error: 'Not an HTML page: application/json',
      });
      expect(await answer(page('<p>x</p>', 'application/xhtml+xml'))).toMatchObject({
        content: 'x',
      });
    });

    it('are the refusal of a private address', async () => {
      for (const url of ['http://127.0.0.1:1/', 'http://169.254.169.254/latest/meta-data']) {
        expect(await createWebScrapeTool().execute({ url }, createToolContext())).toEqual({
          error: expect.stringContaining('Refused to reach'),
          url,
        });
      }
    });

    it('are the error of the network, or the end of the run', async () => {
      const broken = createWebScrapeTool({ fetch: () => Promise.reject(new Error('no route')) });
      expect(await broken.execute({ url: URL_OF_PAGE }, createToolContext())).toMatchObject({
        error: 'no route',
      });

      const controller = new AbortController();
      const stopping = createWebScrapeTool({
        fetch: async (_url, init) => {
          controller.abort();
          init?.signal?.throwIfAborted();
          return page('x');
        },
      });
      expect(
        await stopping.execute(
          { url: URL_OF_PAGE },
          createToolContext({ signal: controller.signal })
        )
      ).toMatchObject({ error: 'Request aborted' });
    });

    it.each([
      [undefined, 30_000],
      [1000, 1000],
    ])('are a timeout (%s) that also covers the body', async (timeout, ms) => {
      vi.useFakeTimers();
      const stalled = createWebScrapeTool({
        fetch: async (_url, init) => {
          const body = new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
            },
          });
          return new Response(body, { headers: { 'content-type': 'text/html' } });
        },
      });
      const result = stalled.execute({ url: URL_OF_PAGE, timeout }, createToolContext());
      await vi.advanceTimersByTimeAsync(ms);
      expect(await result).toMatchObject({ error: `Request timed out after ${ms}ms` });
    });
  });
});
