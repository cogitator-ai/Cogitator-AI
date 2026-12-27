import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserSession } from '@cogitator-ai/browser';

const TITLES: Record<string, string> = { '/one': 'First tab', '/two': 'Second tab' };

describe.skipIf(!process.env.TEST_BROWSER)('Browser: sessions of a real Chromium', () => {
  let server: http.Server;
  let baseUrl: string;
  const cookies = new Map<string, string | undefined>();

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = req.url ?? '/';
      cookies.set(path, req.headers.cookie);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<title>${TITLES[path] ?? 'Page'}</title>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('look to a page as they are configured and leave no browser behind', async () => {
    const session = new BrowserSession({
      viewport: { width: 800, height: 600 },
      locale: 'de-DE',
      timezone: 'Europe/Berlin',
      geolocation: { latitude: 48.8566, longitude: 2.3522 },
      userAgent: 'TestBot/1.0',
      cookies: [{ name: 'preloaded', value: 'yes', domain: '127.0.0.1', path: '/' }],
    });
    await session.start();
    const browser = session.browser!;
    try {
      await session.context!.grantPermissions(['geolocation']);
      await session.page.goto(`${baseUrl}/configured`);

      const seen = await session.page.evaluate(async () => {
        const { coords } = await new Promise<GeolocationPosition>((resolve, reject) =>
          navigator.geolocation.getCurrentPosition(resolve, reject)
        );
        return {
          size: [window.innerWidth, window.innerHeight],
          language: navigator.language,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          userAgent: navigator.userAgent,
          place: [coords.latitude, coords.longitude],
        };
      });
      expect(seen).toEqual({
        size: [800, 600],
        language: 'de-DE',
        timezone: 'Europe/Berlin',
        userAgent: 'TestBot/1.0',
        place: [48.8566, 2.3522],
      });
      expect(cookies.get('/configured')).toBe('preloaded=yes');
    } finally {
      await session.close();
    }
    expect(browser.isConnected()).toBe(false);
  });

  it('carry the cookies of a login over to another session through a file', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'browser-cookies-'));
    const file = join(folder, 'cookies.json');
    const first = new BrowserSession({});
    const second = new BrowserSession({});
    try {
      await first.start();
      await first.setCookies([
        { name: 'login', value: 'ada', domain: '127.0.0.1', path: '/', httpOnly: true },
      ]);
      await first.saveCookies(file);

      await second.start();
      await second.page.goto(`${baseUrl}/before`);
      await second.loadCookies(file);
      await second.page.goto(`${baseUrl}/after`);

      expect(cookies.get('/before')).toBeUndefined();
      expect(cookies.get('/after')).toBe('login=ada');
    } finally {
      await first.close();
      await second.close();
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('keep the tabs apart and act on the one that is switched to', async () => {
    const session = new BrowserSession({});
    try {
      await session.start();
      await session.page.goto(`${baseUrl}/one`);
      await session.newTab(`${baseUrl}/two`);

      expect(await session.page.title()).toBe('Second tab');
      session.switchTab(0);
      expect(await session.page.title()).toBe('First tab');
      await session.closeTab(0);
      expect(session.tabs).toHaveLength(1);
      expect(await session.page.title()).toBe('Second tab');
    } finally {
      await session.close();
    }
  });
});
