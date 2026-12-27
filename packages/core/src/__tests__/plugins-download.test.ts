import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@cogitator-ai/types';
import { download, isLoopbackHost, isPrivateHost } from '../plugins/install/fetch';

const names = vi.hoisted(() => new Map<string, string[]>());

vi.mock('node:dns/promises', () => ({
  lookup: async (host: string) => {
    const found = names.get(host);
    if (!found) throw new Error('ENOTFOUND');
    return found.map((address) => ({ address }));
  },
}));

interface Asked {
  url: string;
  authorization: string | null;
  redirect: RequestInit['redirect'];
}

/** A fetch that answers from `pages`, a string standing for a redirect there */
function web(pages: Readonly<Record<string, string | (() => Response)>>): {
  fetchFn: typeof fetch;
  asked: Asked[];
} {
  const asked: Asked[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    asked.push({
      url,
      authorization: new Headers(init?.headers).get('authorization'),
      redirect: init?.redirect,
    });
    const page = pages[url];
    if (page === undefined) return new Response(null, { status: 404 });
    if (typeof page === 'function') return page();
    return new Response(null, { status: 302, headers: { location: page } });
  };
  return { fetchFn, asked };
}

const START = 'https://market.example/a';

describe('downloads of plugins', () => {
  it('sends its headers only to its own origin, never after a redirect away', async () => {
    const { fetchFn, asked } = web({
      [START]: '/b',
      'https://market.example/b': 'https://cdn.example/c',
      'https://cdn.example/c': () => new Response('body'),
    });
    const body = await download(START, 'The file', {
      headers: { Authorization: 'Bearer secret-token' },
      fetchFn,
    });
    expect(body.toString()).toBe('body');
    expect(asked).toEqual([
      { url: START, authorization: 'Bearer secret-token', redirect: 'manual' },
      {
        url: 'https://market.example/b',
        authorization: 'Bearer secret-token',
        redirect: 'manual',
      },
      { url: 'https://cdn.example/c', authorization: null, redirect: 'manual' },
    ]);
  });

  it.each([
    ['https://[::ffff:169.254.169.254]/latest', /may not point at a loopback/],
    ['https://127.0.0.1/x', /may not point at a loopback/],
    ['http://market.example/x', /must use https/],
    ['file:///etc/hosts', /must use https/],
  ])('refuses %s, asked for or redirected to', async (url, message) => {
    const { fetchFn, asked } = web({ [START]: url });
    await expect(download(url, 'The file', { fetchFn })).rejects.toThrow(message);
    expect(asked).toEqual([]);
    await expect(download(START, 'The file', { fetchFn })).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_INSTALL_FAILED,
      message: expect.stringMatching(message),
    });
    expect(asked.map((entry) => entry.url)).toEqual([START]);
  });

  it('refuses a loopback address before the platform is asked for it', async () => {
    await expect(download('https://localhost:9/x', 'The file')).rejects.toThrow(
      /may not point at a loopback/
    );
  });

  it('follows five redirects and gives up on the sixth', async () => {
    const hop = (index: number) => `https://market.example/${index}`;
    const chain = (length: number) => ({
      ...Object.fromEntries(Array.from({ length }, (_, index) => [hop(index), hop(index + 1)])),
      [hop(length)]: () => new Response('found'),
    });
    const near = web(chain(5));
    const body = await download(hop(0), 'The file', { fetchFn: near.fetchFn });
    expect(body.toString()).toBe('found');
    const far = web(chain(6));
    await expect(download(hop(0), 'The file', { fetchFn: far.fetchFn })).rejects.toThrow(
      /more than 5 redirects/
    );
    expect(far.asked).toHaveLength(6);
  });

  it.each<[string, () => Response, RegExp]>([
    ['a redirect to nowhere', () => new Response(null, { status: 301 }), /redirects nowhere/],
    ['an error page', () => new Response('body', { status: 500 }), /answered HTTP 500/],
    [
      'a body announced as too large',
      () => new Response('small', { headers: { 'content-length': '11' } }),
      /larger than 10 bytes/,
    ],
  ])('fails on %s', async (_name, page, message) => {
    const { fetchFn } = web({ [START]: page });
    await expect(download(START, 'The file', { fetchFn, maxBytes: 10 })).rejects.toThrow(message);
  });

  it('stops reading a body once it is larger than allowed', async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled++;
            controller.enqueue(new Uint8Array(4));
          },
          cancel() {
            cancelled = true;
          },
        })
      );
    const { fetchFn } = web({ [START]: endless });
    await expect(download(START, 'The file', { fetchFn, maxBytes: 10 })).rejects.toThrow(
      /larger than 10 bytes/
    );
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(10);
  });

  it('takes a body of exactly the size allowed, and an empty one', async () => {
    const { fetchFn } = web({
      [START]: () => new Response('0123456789', { headers: { 'content-length': '10' } }),
      'https://market.example/empty': () => new Response(null),
    });
    const full = await download(START, 'The file', { fetchFn, maxBytes: 10 });
    expect(full.toString()).toBe('0123456789');
    expect(await download('https://market.example/empty', 'The file', { fetchFn })).toHaveLength(0);
  });

  it('stops with the signal it is given', async () => {
    const fetchFn: typeof fetch = async (_input, init) => {
      init?.signal?.throwIfAborted();
      return new Response('body');
    };
    const signal = AbortSignal.abort(new Error('the install stopped'));
    await expect(download(START, 'The file', { fetchFn, signal })).rejects.toThrow(
      'the install stopped'
    );
  });
});

describe('names a download resolves', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    names.clear();
  });

  const resolving = (addresses: Record<string, string[]>) => {
    const asked: string[] = [];
    for (const [host, found] of Object.entries(addresses)) names.set(host, found);
    vi.stubGlobal('fetch', async (input: URL) => {
      asked.push(input.href);
      return input.hostname === 'moved.example'
        ? new Response(null, { status: 302, headers: { location: 'https://inside.example/x' } })
        : new Response('body');
    });
    return asked;
  };

  it('asks no host whose name leads to this machine or a metadata address', async () => {
    const asked = resolving({
      'inside.example': ['93.184.216.34', '169.254.169.254'],
      'six.example': ['::1'],
      'moved.example': ['93.184.216.34'],
    });
    for (const host of ['inside.example', 'six.example', 'moved.example']) {
      await expect(download(`https://${host}/x`, 'The file')).rejects.toThrow(
        /resolves to a loopback, link-local or metadata address/
      );
    }
    expect(asked).toEqual(['https://moved.example/x']);
  });

  it('takes public addresses, and leaves a name it cannot resolve to fetch', async () => {
    const asked = resolving({ 'open.example': ['93.184.216.34'] });
    for (const url of ['https://open.example/x', 'https://gone.example/x', 'https://1.1.1.1/x']) {
      expect((await download(url, 'The file')).toString()).toBe('body');
    }
    expect(asked).toHaveLength(3);
  });
});

describe('hosts a download may not reach', () => {
  it.each([
    'localhost',
    'LOCALHOST',
    'api.localhost',
    'localhost.',
    'metadata.google.internal',
    'metadata.google.internal.',
    '127.0.0.1',
    '127.8.8.8',
    '169.254.169.254',
    '100.100.100.200',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    new URL('https://[::ffff:127.0.0.1]/').hostname,
    new URL('https://[::ffff:169.254.169.254]/').hostname,
    '[::ffff:7f00:1]',
    '[::127.0.0.1]',
    '[::]',
    '[::1]',
    '[fd00:ec2::254]',
    '[fc00::1]',
    '[fe80::1]',
    '[fe80::1%en0]',
    '[fec0::1]',
    '[64:ff9b::a9fe:a9fe]',
    '[2002:7f00:1::]',
    '[ff02::1]',
  ])('%s is private', (host) => {
    expect(isPrivateHost(host)).toBe(true);
  });

  it.each([
    'example.com',
    'localhost.example.com',
    'notlocalhost',
    '1.1.1.1',
    '223.255.255.255',
    '169.253.1.1',
    '100.100.100.201',
    '100.100.101.200',
    '100.101.100.200',
    '101.100.100.200',
    '168.254.1.1',
    '[65:ff9b::a9fe:a9fe]',
    '[64:ff9c::a9fe:a9fe]',
    '[2606:4700::1111]',
    '[2606:4700:0:0:0:0:0:1]',
    '[::ffff:8.8.8.8]',
    '[64:ff9b::808:808]',
    '[2002:808:808::]',
    '[1::1]',
  ])('%s is public', (host) => {
    expect(isPrivateHost(host)).toBe(false);
  });

  it.each([
    ['localhost', true],
    ['127.0.0.1', true],
    ['127.8.8.8', true],
    ['[::1]', true],
    ['[::ffff:7f00:1]', true],
    ['[fe80::1]', false],
    ['[::2]', false],
    ['[1::1]', false],
    ['[::ffff:8.8.8.8]', false],
    ['0.0.0.0', false],
    ['localhost.example.com', false],
  ])('%s is this machine: %s', (host, expected) => {
    expect(isLoopbackHost(host)).toBe(expected);
  });
});
