import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright';
import { BrowserSession, applyClientHints } from '@cogitator-ai/browser';
import type { BrowserSessionConfig } from '@cogitator-ai/types';

const describeIfBrowser = process.env.TEST_BROWSER ? describe : describe.skip;

interface SeenRequest {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface ScriptHints {
  platform: string;
  brands: { brand: string; version: string }[];
  fullVersionList: { brand: string; version: string }[];
  uaPlatform: string;
}

const HINTS_SCRIPT = `
  window.hints = navigator.userAgentData
    .getHighEntropyValues(['fullVersionList'])
    .then((values) => ({
      platform: navigator.platform,
      brands: navigator.userAgentData.brands,
      fullVersionList: values.fullVersionList,
      uaPlatform: navigator.userAgentData.platform,
    }));
`;

const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/';

const readHints = (target: Pick<Page, 'evaluate'>): Promise<ScriptHints> =>
  target.evaluate(() => (window as unknown as { hints: Promise<ScriptHints> }).hints);

describeIfBrowser('Stealth client hints E2E', () => {
  let server: http.Server;
  let port: number;
  let version: string;
  let requests: SeenRequest[];

  const seen = (path: string) => {
    const request = requests.find((candidate) => candidate.path === path);
    if (!request) throw new Error(`No request for ${path}`);
    return request.headers;
  };

  const withSession = async (
    config: BrowserSessionConfig,
    run: (session: BrowserSession) => Promise<void>
  ) => {
    const session = new BrowserSession(config);
    try {
      await session.start();
      await run(session);
    } finally {
      await session.close();
    }
  };

  const edge = () =>
    `${CHROME}${version.split('.')[0]}.0.0.0 Safari/537.36 Edg/153.0.0.0`.replace(
      'X11; Linux x86_64',
      'Windows NT 10.0; Win64; x64'
    );

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = req.url ?? '/';
      const request: SeenRequest = { path, headers: req.headers, body: '' };
      requests.push(request);
      req.on('data', (chunk: Buffer) => (request.body += chunk.toString()));
      res.setHeader('Accept-CH', 'Sec-CH-UA-Full-Version-List');
      if (path === '/redirect') {
        res.writeHead(302, { Location: '/landed' });
        res.end();
        return;
      }
      if (path === '/worker.js') {
        res.setHeader('Content-Type', 'text/javascript');
        res.end('postMessage(navigator.userAgentData.brands)');
        return;
      }
      res.setHeader('Content-Type', 'text/html');
      const frame =
        path === '/outer'
          ? `<iframe src="http://127.0.0.1:${port}/inner"></iframe>`
          : path === '/inner'
            ? `<iframe src="http://localhost:${port}/innermost"></iframe>`
            : '';
      res.end(`<script>${HINTS_SCRIPT}</script>${frame}`);
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    port = (server.address() as AddressInfo).port;
    const browser = await chromium.launch();
    version = browser.version();
    await browser.close();
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    requests = [];
  });

  it('names Chrome where a plain headless browser names HeadlessChrome', async () => {
    const plain = await chromium.launch();
    let native: ScriptHints;
    try {
      const page = await plain.newPage();
      await page.goto(`http://localhost:${port}/plain`);
      native = await readHints(page);
    } finally {
      await plain.close();
    }
    expect(JSON.stringify(native.brands)).toContain('HeadlessChrome');
    const asChrome = (list: ScriptHints['brands']) =>
      list.map((entry) => ({
        ...entry,
        brand: entry.brand.replace('HeadlessChrome', 'Google Chrome'),
      }));

    const userAgent = `${CHROME}${version.split('.')[0]}.0.0.0 Safari/537.36`;
    await withSession({ stealth: true, userAgent }, async ({ page }) => {
      await page.goto(`http://localhost:${port}/first`);
      await page.goto(`http://localhost:${port}/second`);
      const hints = await readHints(page);
      expect(hints.brands).toEqual(asChrome(native.brands));
      expect(hints.fullVersionList).toEqual(asChrome(native.fullVersionList));
    });
    const headers = JSON.stringify([seen('/first'), seen('/second')]);
    expect(headers).not.toContain('Headless');
    expect(seen('/first')['sec-ch-ua']).toContain(`"Google Chrome";v="${version.split('.')[0]}"`);
    expect(seen('/second')['sec-ch-ua-full-version-list']).toContain(
      `"Google Chrome";v="${version}"`
    );
  });

  it('agrees with the random user agent', async () => {
    await withSession({ stealth: true }, async ({ page }) => {
      await page.goto(`http://localhost:${port}/random`);
      const { brands } = await readHints(page);
      const headers = seen('/random');
      const product = headers['user-agent']?.includes('Edg/') ? 'Microsoft Edge' : 'Google Chrome';
      const major = version.split('.')[0];
      expect(headers['user-agent']).toContain(`Chrome/${major}.`);
      expect(headers['sec-ch-ua']).toContain(`"${product}";v="`);
      expect(headers['sec-ch-ua']).toContain(`"Chromium";v="${major}"`);
      expect(brands.map(({ brand }) => brand)).toContain(product);
      expect(JSON.stringify([headers, brands])).not.toContain('Headless');
    });
  });

  it('covers popups from their first request, nested cross-site frames and workers', async () => {
    await withSession({ stealth: true, userAgent: edge(), locale: 'de-DE' }, async ({ page }) => {
      await page.goto(`http://localhost:${port}/outer`);
      await expect.poll(() => page.frames().length).toBe(3);
      await expect.poll(() => requests.some(({ path }) => path === '/innermost')).toBe(true);
      for (const frame of page.frames()) {
        await frame.waitForLoadState();
        const hints = await readHints(frame);
        expect(hints.brands.map(({ brand }) => brand)).toContain('Microsoft Edge');
        expect(hints).toMatchObject({ platform: 'Win32', uaPlatform: 'Windows' });
      }

      const [popup] = await Promise.all([
        page.waitForEvent('popup'),
        page.evaluate(() => void window.open('/popup')),
      ]);
      await popup.waitForLoadState();
      expect(JSON.stringify(await readHints(popup))).not.toContain('Headless');

      const workerBrands = await page.evaluate(
        () =>
          new Promise<unknown>((resolve) => {
            new Worker('/worker.js').onmessage = (event) => resolve(event.data);
          })
      );
      expect(JSON.stringify(workerBrands)).toContain('Microsoft Edge');
    });

    for (const path of ['/outer', '/inner', '/innermost', '/popup']) {
      expect(seen(path)['sec-ch-ua'], path).toContain('Microsoft Edge');
      expect(seen(path)['sec-ch-ua-platform'], path).toBe('"Windows"');
      expect(seen(path)['accept-language'], path).toMatch(/^de-DE/);
    }
  });

  it('covers every popup, redirected and posted ones too', async () => {
    const opened = Array.from({ length: 8 }, (_, index) => `/popup-${index}`);
    await withSession({ stealth: true, userAgent: edge() }, async ({ page }) => {
      await page.goto(`http://localhost:${port}/opener`);
      const popupOf = async (open: (path: string) => void, path: string) => {
        const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(open, path)]);
        await popup.waitForLoadState();
        const hints = await readHints(popup);
        expect(
          hints.brands.map(({ brand }) => brand),
          path
        ).toContain('Microsoft Edge');
        await popup.close();
      };

      for (const path of [...opened, '/redirect']) {
        await popupOf((url) => void window.open(url), path);
      }
      await popupOf((url) => {
        const form = document.createElement('form');
        form.method = 'post';
        form.action = url;
        form.target = '_blank';
        form.innerHTML = '<input name="question" value="42">';
        document.body.append(form);
        form.submit();
      }, '/posted');
    });

    for (const path of [...opened, '/redirect', '/landed', '/posted']) {
      const headers = seen(path);
      expect(headers['sec-ch-ua'], path).toContain('Microsoft Edge');
      expect(JSON.stringify(headers), path).not.toContain('Headless');
    }
    expect(requests.find(({ path }) => path === '/posted')?.body).toBe('question=42');
  });

  it('covers a persistent profile and tabs opened later', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'cogitator-hints-profile-'));
    try {
      await withSession({ stealth: true, persistentContext: profile }, async (session) => {
        await session.page.goto(`http://localhost:${port}/profile`);
        await session.newTab(`http://localhost:${port}/tab`);
      });
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
    for (const path of ['/profile', '/tab']) {
      expect(seen(path)['sec-ch-ua'], path).toMatch(/Google Chrome|Microsoft Edge/);
      expect(seen(path)['user-agent'], path).toContain(`Chrome/${version.split('.')[0]}.`);
    }
  });

  it('covers cross-site frames that run in processes of their own', async () => {
    const browser = await chromium.launch({ args: ['--site-per-process'] });
    try {
      const context = await browser.newContext({ userAgent: edge() });
      await applyClientHints(context, { userAgent: edge() });
      const page = await context.newPage();
      await page.goto(`http://localhost:${port}/outer`);
      await expect.poll(() => requests.some(({ path }) => path === '/innermost')).toBe(true);

      for (const path of ['/inner', '/innermost']) {
        const frame = page.frame({ url: (url) => url.pathname === path });
        if (!frame) throw new Error(`No frame for ${path}`);
        await expect(context.newCDPSession(frame)).resolves.toBeDefined();
        const hints = await readHints(frame);
        expect(hints.brands.map(({ brand }) => brand)).toContain('Microsoft Edge');
        expect(hints).toMatchObject({ platform: 'Win32', uaPlatform: 'Windows' });
        expect(seen(path)['sec-ch-ua'], path).toContain('Microsoft Edge');
      }
    } finally {
      await browser.close();
    }
  });

  it('leaves the hints alone when fingerprint randomization is off', async () => {
    await withSession({ stealth: { fingerprintRandomization: false } }, async ({ page }) => {
      await page.goto(`http://localhost:${port}/off`);
    });
    expect(seen('/off')['sec-ch-ua']).toContain('HeadlessChrome');
  });

  it('keeps the contexts of one browser apart', async () => {
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch();
      const other = await browser.newContext();
      const context = await browser.newContext({ userAgent: edge() });
      await applyClientHints(context, { userAgent: edge() });
      expect(context.pages()).toEqual([]);

      await (await context.newPage()).goto(`http://localhost:${port}/own`);
      await (await other.newPage()).goto(`http://localhost:${port}/other`);
      expect(seen('/own')['sec-ch-ua']).toContain('Microsoft Edge');
      expect(seen('/other')['sec-ch-ua']).toContain('HeadlessChrome');

      await context.close();
      await (await other.newPage()).goto(`http://localhost:${port}/after`);
      expect(seen('/after')['sec-ch-ua']).toContain('HeadlessChrome');
    } finally {
      await browser?.close();
    }
  });
});
