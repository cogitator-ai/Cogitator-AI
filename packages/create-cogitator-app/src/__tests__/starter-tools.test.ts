import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import ts from 'typescript';
import { CALCULATOR_TS, FETCH_URL_TS } from '../kit/features/starter-tools.js';

interface CalculatorModule {
  evaluate: (expression: string) => number;
  calculator: { description: string };
}

interface FetchedPage {
  url: string;
  status: number;
  contentType: string;
  truncated: boolean;
  content: string;
}

interface FetchUrlModule {
  isPrivateAddress: (address: string) => boolean;
  fetchUrl: {
    execute: (args: { url: string }, context: { signal: AbortSignal }) => Promise<FetchedPage>;
  };
}

/**
 * A generated file compiled and loaded as a project would run it,
 * with `tool()` of @cogitator-ai/core reduced to returning its definition, and
 * `fetch` and the modules in `given` in place of the real ones.
 */
function load<T>(
  source: string,
  given: { fetch?: typeof fetch; modules?: Record<string, unknown> } = {}
): T {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const requireReal = createRequire(import.meta.url);
  const module = { exports: {} as Record<string, unknown> };
  const requireModule = (specifier: string): unknown =>
    specifier === '@cogitator-ai/core'
      ? { tool: (definition: unknown) => definition }
      : (given.modules?.[specifier] ?? requireReal(specifier));
  compileFunction(outputText, ['module', 'exports', 'require', 'fetch'])(
    module,
    module.exports,
    requireModule,
    given.fetch
  );
  return module.exports as unknown as T;
}

describe('generated calculator', () => {
  const { evaluate, calculator } = load<CalculatorModule>(CALCULATOR_TS);

  it('evaluates arithmetic with the usual precedence', () => {
    expect(evaluate('1 + 2 * 3')).toBe(7);
    expect(evaluate('2 ^ 3 ^ 2')).toBe(512);
    expect(evaluate('17.5 / 100 * 2480')).toBe(434);
  });

  it('keeps % the remainder of a division', () => {
    expect(evaluate('10 % 3')).toBe(1);
    expect(evaluate('10 % -3')).toBe(1);
    expect(evaluate('max(1, 5, 3) % (1 + 1)')).toBe(1);
  });

  it('knows no name that only every object has', () => {
    expect(() => evaluate('constructor ^ 0')).toThrow('Unknown name "constructor"');
  });

  it('tells a model that wrote a percentage how to write it', () => {
    expect(() => evaluate('17.5% * 2480')).toThrow(
      '"%" is the remainder of a division and needs a number after it. For a percentage divide by 100: 17.5% is 17.5 / 100'
    );
    expect(() => evaluate('(20%)')).toThrow('20% is 20 / 100');
    expect(() => evaluate('20 %')).toThrow('remainder of a division');
  });

  it('says in its description what % means', () => {
    expect(calculator.description).toContain('% as the remainder of a division');
    expect(calculator.description).toContain('17.5 / 100 * 2480');
  });
});

describe('generated fetch_url', () => {
  const { isPrivateAddress } = load<FetchUrlModule>(FETCH_URL_TS);

  it.each([
    '127.0.0.1',
    '169.254.169.254',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:0:7f00:1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::1',
    '2002:7f00:1::',
    '2001:0:4136:e378:8000:63bf:80ff:fffe',
    'fec0::1',
    '192.0.0.1',
    '192.0.2.1',
    '198.51.100.1',
    '203.0.113.1',
    '255.255.255.255',
    '64:ff9b::f000:1',
    '100::1',
    '2001:db8::1',
    '3fff::1',
    '5f00::1',
    'not an address',
  ])('does not reach %s', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '::ffff:8.8.8.8', '64:ff9b::808:808', '2001:4860:4860::8888'])(
    'reaches %s',
    (address) => {
      expect(isPrivateAddress(address)).toBe(false);
    }
  );
});

describe('a page fetched by the generated fetch_url', () => {
  const HOSTS: Record<string, string[]> = {
    'example.com': ['93.184.216.34'],
    'other.example': ['93.184.216.35'],
    'rebound.example': ['93.184.216.34', '10.0.0.5'],
  };

  type Answer = () => Response;

  function fetcher(pages: Record<string, Answer>) {
    const requested: string[] = [];
    const { fetchUrl } = load<FetchUrlModule>(FETCH_URL_TS, {
      fetch: async (input, init) => {
        const url = String(input);
        requested.push(url);
        expect(init?.redirect).toBe('manual');
        const page = pages[url];
        if (!page) throw new Error(`no page at ${url}`);
        return page();
      },
      modules: {
        'node:dns/promises': {
          lookup: async (host: string) => (HOSTS[host] ?? []).map((address) => ({ address })),
        },
      },
    });
    return {
      requested,
      get: (url: string) => fetchUrl.execute({ url }, { signal: new AbortController().signal }),
    };
  }

  const redirect = (location: string): Answer => {
    return () => new Response(null, { status: 302, headers: { location } });
  };
  const text = (body: BodyInit, contentType = 'text/plain'): Answer => {
    return () => new Response(body, { headers: { 'content-type': contentType } });
  };

  it.each([
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://[::1]:8080/',
    'http://rebound.example/',
    'file:///etc/hosts',
  ])('is never one at %s', async (url) => {
    const { get, requested } = fetcher({});
    await expect(get(url)).rejects.toThrow(/not on the public internet|Only http and https/);
    expect(requested).toEqual([]);
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://rebound.example/',
    '//localhost.example@10.0.0.5/',
    'ftp://other.example/',
  ])('is not one a public page redirects to at %s', async (location) => {
    const { get, requested } = fetcher({
      'https://example.com/': redirect('https://other.example/next'),
      'https://other.example/next': redirect(location),
    });
    await expect(get('https://example.com/')).rejects.toThrow(
      /not on the public internet|Only http and https/
    );
    expect(requested).toEqual(['https://example.com/', 'https://other.example/next']);
  });

  it('is found through redirects, relative ones too, but not through endless ones', async () => {
    const { get, requested } = fetcher({
      'https://example.com/a/old': redirect('../new'),
      'https://example.com/new': text('{"moved":true}', 'application/json'),
      'https://example.com/loop': redirect('/loop'),
    });
    expect(await get('https://example.com/a/old')).toEqual({
      url: 'https://example.com/new',
      status: 200,
      contentType: 'application/json',
      truncated: false,
      content: '{"moved":true}',
    });

    requested.length = 0;
    await expect(get('https://example.com/loop')).rejects.toThrow('Stopped after 5 redirects');
    expect(requested).toHaveLength(6);
  });

  it('is cut at 200 kB without reading the rest', async () => {
    let sent = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        sent += 30_000;
        controller.enqueue(new Uint8Array(30_000).fill(97));
      },
      cancel: () => {
        cancelled = true;
      },
    });
    const page = await fetcher({ 'https://example.com/': text(endless) }).get(
      'https://example.com/'
    );
    expect(page.truncated).toBe(true);
    expect(page.content).toHaveLength(200_000);
    expect(sent).toBeLessThan(400_000);
    expect(cancelled).toBe(true);
  });

  it('is read as text without scripts when it is HTML, and left as it is when it is not', async () => {
    const html =
      '<html><head><title>x</title></head><body><h1>Tom &amp; Ann &#x263a;</h1>' +
      '<p>One<br>Two</p><script>steal()</script></body></html>';
    const { get } = fetcher({
      'https://example.com/page': text(html, 'text/html; charset=utf-8'),
      'https://example.com/raw': text(html),
    });
    expect((await get('https://example.com/page')).content).toBe('Tom & Ann \u263a\n\nOne\nTwo');
    expect((await get('https://example.com/raw')).content).toBe(html);
  });
});
