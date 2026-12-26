import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserSessionConfig } from '@cogitator-ai/types';
import { BrowserSession } from '../session';
import { FakeBrowser, FakeContext, FakePage, launched } from './fake-playwright';

vi.mock('playwright', () => import('./fake-playwright'));

beforeEach(() => {
  launched.browsers.length = 0;
  launched.profiles.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

const contextOf = (session: BrowserSession) => session.context as unknown as FakeContext;
const pageOf = (page: unknown) => page as FakePage;

async function start(config?: BrowserSessionConfig) {
  const session = new BrowserSession(config);
  await session.start();
  return session;
}

describe('BrowserSession', () => {
  describe('launch options', () => {
    it('starts a headless Chromium at 1280x720 with 30 s and 10 s timeouts', async () => {
      const session = await start();
      const [browser] = launched.browsers;
      expect([browser!.engine, browser!.options]).toEqual(['chromium', { headless: true }]);
      expect(contextOf(session).options).toEqual({ viewport: { width: 1280, height: 720 } });
      expect(contextOf(session).timeouts).toEqual({ navigation: 30_000, action: 10_000 });
    });

    it('hands the config to the browser and its context', async () => {
      const session = await start({
        browser: 'firefox',
        headless: false,
        viewport: { width: 800, height: 600 },
        timeout: 5_000,
        actionTimeout: 1_000,
        locale: 'en-GB',
        timezone: 'Europe/London',
        geolocation: { latitude: 51.5, longitude: 0 },
        userAgent: 'CustomAgent/1.0',
        proxy: 'http://proxy.test:8080',
        cookies: [{ name: 'token', value: 'xyz', domain: '.site.test' }],
      });
      const [browser] = launched.browsers;
      expect(browser!.engine).toBe('firefox');
      expect(browser!.options).toEqual({
        headless: false,
        proxy: { server: 'http://proxy.test:8080' },
      });
      const context = contextOf(session);
      expect(context.options).toEqual({
        viewport: { width: 800, height: 600 },
        locale: 'en-GB',
        timezoneId: 'Europe/London',
        geolocation: { latitude: 51.5, longitude: 0 },
        permissions: ['geolocation'],
        userAgent: 'CustomAgent/1.0',
      });
      expect(context.timeouts).toEqual({ navigation: 5_000, action: 1_000 });
      expect(context.jar).toEqual([
        { name: 'token', value: 'xyz', domain: '.site.test', path: '/' },
      ]);
    });

    it('passes the credentials of a proxy', async () => {
      const proxy = { server: 'http://proxy.test:8080', username: 'user', password: 'pass' };
      await start({ proxy });
      expect(launched.browsers[0]!.options.proxy).toEqual(proxy);
    });
  });

  describe('lifecycle', () => {
    it('closes its browser once and can start again', async () => {
      const session = await start();
      const [browser] = launched.browsers;
      expect(session.started).toBe(true);
      expect(session.browser).toBe(browser);
      await session.close();
      await session.close();
      expect(browser!.closes).toBe(1);
      expect([session.started, session.browser, session.context]).toEqual([false, null, null]);

      await session.start();
      expect(launched.browsers).toHaveLength(2);
      expect(session.tabs).toHaveLength(1);
    });

    it('closes with "await using"', async () => {
      const session = await start();
      await session[Symbol.asyncDispose]();
      expect(launched.browsers[0]!.closes).toBe(1);
    });

    it('refuses work before the start, and a second start', async () => {
      const session = new BrowserSession();
      expect(() => session.page).toThrow('BrowserSession not started');
      await expect(session.newTab()).rejects.toThrow('BrowserSession not started');
      await expect(session.getCookies()).rejects.toThrow('BrowserSession not started');
      await expect(session.setCookies([])).rejects.toThrow('BrowserSession not started');
      const starting = session.start();
      await expect(session.start()).rejects.toThrow('Session already started');
      await starting;
      await expect(session.start()).rejects.toThrow('Session already started');
      expect(launched.browsers).toHaveLength(1);
    });

    it('launches a single browser for concurrent ensureStarted calls', async () => {
      const session = new BrowserSession();
      await Promise.all([session.ensureStarted(), session.ensureStarted()]);
      await session.ensureStarted();
      expect(launched.browsers).toHaveLength(1);
      expect(session.started).toBe(true);
    });

    it('closes a browser that is still starting', async () => {
      const session = new BrowserSession();
      const starting = session.start();
      await session.close();
      await starting;
      expect(launched.browsers.map((browser) => browser.closes)).toEqual([1]);
      expect(session.started).toBe(false);
    });

    it.each([
      ['the context', () => vi.spyOn(FakeBrowser.prototype, 'newContext')],
      ['the first page', () => vi.spyOn(FakeContext.prototype, 'newPage')],
      ['the cookies', () => vi.spyOn(FakeContext.prototype, 'addCookies')],
      ['the stealth scripts', () => vi.spyOn(FakeContext.prototype, 'addInitScript')],
    ])('leaves no browser behind when %s fails, and can start again', async (_step, spy) => {
      spy().mockRejectedValueOnce(new Error('boom'));
      const session = new BrowserSession({
        browser: 'webkit',
        stealth: true,
        cookies: [{ name: 'a', value: 'b', domain: 'site.test', path: '/' }],
      });
      await expect(session.start()).rejects.toThrow('boom');
      expect(launched.browsers.map((browser) => browser.closes)).toEqual([1]);
      expect(session.started).toBe(false);
      await session.start();
      expect(session.started).toBe(true);
    });

    it('starts anew after the browser went away by itself', async () => {
      const session = await start();
      await contextOf(session).close();
      expect(session.started).toBe(false);
      expect(() => session.page).toThrow('BrowserSession not started');
      await session.ensureStarted();
      expect(launched.browsers).toHaveLength(2);
    });

    it('is not reset by the late close of a context it left', async () => {
      const session = await start();
      const old = contextOf(session);
      await session.close();
      await session.start();
      old.emit('close');
      old.emit('page', {});
      expect(session.started).toBe(true);
      expect(session.tabs).toHaveLength(1);
    });

    it('tells onStart listeners of every start, and at once of a running context', async () => {
      const session = new BrowserSession();
      const before = vi.fn();
      const unsubscribe = session.onStart(before);
      await session.start();
      expect(before).toHaveBeenCalledExactlyOnceWith(session.context);
      const after = vi.fn();
      session.onStart(after);
      expect(after).toHaveBeenCalledExactlyOnceWith(session.context);

      unsubscribe();
      await session.close();
      await session.start();
      expect(before).toHaveBeenCalledTimes(1);
      expect(after).toHaveBeenCalledTimes(2);
    });
  });

  describe('persistentContext', () => {
    it('opens the profile with the options of both, uses its page, and closes it', async () => {
      const session = await start({
        persistentContext: '/tmp/profile',
        locale: 'de-DE',
        proxy: 'http://proxy.test:8080',
      });
      const [profile, context] = launched.profiles[0]!;
      expect(profile).toBe('/tmp/profile');
      expect(context.options).toEqual({
        headless: true,
        proxy: { server: 'http://proxy.test:8080' },
        viewport: { width: 1280, height: 720 },
        locale: 'de-DE',
      });
      expect(launched.browsers).toEqual([]);
      expect(session.browser).toBeNull();
      expect(session.tabs).toEqual(context.opened);
      expect(context.opened).toHaveLength(1);

      await session.close();
      expect(context.closed).toBe(true);
      expect(session.started).toBe(false);
    });

    it('is closed when the start fails halfway', async () => {
      vi.spyOn(FakeContext.prototype, 'addCookies').mockRejectedValueOnce(new Error('bad cookie'));
      const session = new BrowserSession({
        persistentContext: '/tmp/profile',
        cookies: [{ name: 'a', value: 'b', domain: 'site.test', path: '/' }],
      });
      await expect(session.start()).rejects.toThrow('bad cookie');
      expect(launched.profiles[0]![1].closed).toBe(true);
    });
  });

  describe('stealth', () => {
    const defaults = {
      humanLikeTyping: true,
      humanLikeMouse: true,
      fingerprintRandomization: true,
      blockWebDriver: true,
      evasionScripts: [],
    };

    it.each([
      [undefined, null],
      [false, null],
      [true, defaults],
      [{ humanLikeMouse: false }, { ...defaults, humanLikeMouse: false }],
    ])('with stealth %j has the config %j', (stealth, config) => {
      const session = new BrowserSession({ stealth });
      expect(session.stealthConfig).toEqual(config);
      expect(session.stealthEnabled).toBe(config !== null);
    });

    it('names the version that runs in the user agent and hides the automation', async () => {
      const session = await start({ browser: 'webkit', stealth: true, locale: 'de-DE' });
      const { options, initScripts } = contextOf(session);
      expect(options.userAgent).toContain('Version/147.0 Safari');
      expect(initScripts.join('\n')).toContain('["de-DE","de"]');
      expect(initScripts.join('\n')).toContain('MacIntel');
    });

    it('makes the client hints of Chromium agree with its user agent, unless it is the real one', async () => {
      const disguised = await start({ stealth: true });
      const [hints] = contextOf(disguised).initScripts;
      expect(hints).toContain('"version":"147"');
      const real = await start({ stealth: { fingerprintRandomization: false } });
      expect(contextOf(real).initScripts.join('\n')).not.toContain('"version":"147"');
      const commands = launched.browsers.map((browser) => browser.protocol.commands.length > 0);
      expect(commands).toEqual([true, false]);
    });

    it('asks a short-lived browser for the version before opening a profile', async () => {
      await start({ browser: 'firefox', stealth: true, persistentContext: '/tmp/profile' });
      expect(launched.profiles[0]![1].options.userAgent).toContain('Firefox/147.0');
      expect(launched.browsers.map((browser) => browser.closes)).toEqual([1]);
    });

    it('keeps the user agent of the config, and the real one without randomization', async () => {
      const own = await start({ browser: 'webkit', stealth: true, userAgent: 'X11; Linux Own/1' });
      expect(contextOf(own).options.userAgent).toBe('X11; Linux Own/1');
      expect(contextOf(own).initScripts.join('\n')).toContain('Linux x86_64');
      const real = await start({
        browser: 'webkit',
        stealth: { fingerprintRandomization: false },
      });
      expect(contextOf(real).options).not.toHaveProperty('userAgent');
    });

    it('adds no scripts without stealth', async () => {
      expect(contextOf(await start()).initScripts).toEqual([]);
    });
  });

  describe('robots', () => {
    const robots = {
      allows: async (url: string) => !new URL(url).pathname.startsWith('/private'),
    };

    it.each([
      ['https://site.test/private/x', true, ['blockedbyclient']],
      ['https://site.test/news', true, 'passed'],
      ['https://site.test/private/logo.png', false, 'passed'],
    ])('for %s, a navigation: %s, does %j', async (url, navigation, expected) => {
      const session = await start({ robots });
      const [[pattern, handler]] = contextOf(session).routes as [[string, never]];
      expect(pattern).toBe('**/*');
      const done: unknown[] = [];
      await (handler as (route: unknown) => Promise<void>)({
        request: () => ({ url: () => url, isNavigationRequest: () => navigation }),
        fallback: async () => done.push('passed'),
        abort: async (reason: string) => done.push([reason]),
      });
      expect(done).toEqual([expected]);
    });

    it('explains a disallowed tab and closes it again', async () => {
      const session = await start({ robots });
      await expect(session.newTab('https://site.test/private/x')).rejects.toThrow(
        'robots.txt does not allow visiting https://site.test/private/x'
      );
      expect(session.tabs).toHaveLength(1);
      expect(contextOf(session).pages()).toHaveLength(1);
    });

    it('intercepts nothing without a checker', async () => {
      expect(contextOf(await start()).routes).toEqual([]);
    });
  });

  describe('tabs', () => {
    /** A session with pages 0, 1 and 2, the last one active */
    async function threeTabs() {
      const session = await start();
      await session.newTab();
      await session.newTab();
      return { session, pages: session.tabs };
    }

    it('opens a tab at a URL within the navigation timeout and makes it active', async () => {
      const session = await start({ timeout: 5_000 });
      const page = await session.newTab('https://site.test/');
      expect(pageOf(page).visited).toEqual([['https://site.test/', { timeout: 5_000 }]]);
      expect(session.tabs).toHaveLength(2);
      expect(session.page).toBe(page);
    });

    it('closes a tab whose page does not open', async () => {
      const session = await start();
      const [first] = session.tabs;
      await expect(session.newTab('https://unreachable.test/')).rejects.toThrow(
        'ERR_NAME_NOT_RESOLVED'
      );
      expect(session.tabs).toEqual([first]);
      expect(session.page).toBe(first);
      expect(contextOf(session).pages()).toEqual([first]);
    });

    it('tracks popups without leaving the active tab', async () => {
      const session = await start();
      const popup = await contextOf(session).newPage();
      expect(session.tabs[1]).toBe(popup);
      expect(session.activeTabIndex).toBe(0);
    });

    it('hands out a copy of the tab list', async () => {
      const session = await start();
      session.tabs.pop();
      expect(session.tabs).toHaveLength(1);
    });

    it.each([
      { active: 2, close: undefined, page: 1, left: [0, 1] },
      { active: 2, close: 0, page: 2, left: [1, 2] },
      { active: 0, close: undefined, page: 1, left: [1, 2] },
      { active: 0, close: 2, page: 0, left: [0, 1] },
      { active: 1, close: 1, page: 2, left: [0, 2] },
    ])(
      'with tab $active active, closing tab $close leaves page $page active',
      async ({ active, close, page, left }) => {
        const { session, pages } = await threeTabs();
        session.switchTab(active);
        await session.closeTab(close);
        expect(session.tabs).toEqual(left.map((index) => pages[index]));
        expect(session.page).toBe(pages[page]);
        expect(contextOf(session).pages()).toHaveLength(2);
      }
    );

    it.each([
      { active: 2, gone: [1], page: 2 },
      { active: 0, gone: [0], page: 1 },
      { active: 2, gone: [2], page: 1 },
      { active: 1, gone: [1, 2], page: 0 },
    ])(
      'with tab $active active and $gone closed by the site, page $page is active',
      async ({ active, gone, page }) => {
        const { session, pages } = await threeTabs();
        session.switchTab(active);
        for (const index of gone) await pages[index]!.close();
        expect(session.tabs).toHaveLength(3 - gone.length);
        expect(session.page).toBe(pages[page]);
      }
    );

    it('goes back to the tab that was active when a new one does not open', async () => {
      const session = await start();
      const first = session.page;
      await session.newTab();
      session.switchTab(0);
      vi.spyOn(FakePage.prototype, 'goto').mockRejectedValueOnce(new Error('no such site'));
      await expect(session.newTab('https://gone.test')).rejects.toThrow('no such site');
      expect(session.page).toBe(first);
      expect(session.tabs).toHaveLength(2);
    });

    it('counts tabs without those the site closed', async () => {
      const { session, pages } = await threeTabs();
      await pages[1]!.close();
      session.switchTab(1);
      expect(session.page).toBe(pages[2]);
      expect(session.activeTabIndex).toBe(1);
    });

    it('refuses an index it has no tab for, and closing the last tab', async () => {
      const { session, pages } = await threeTabs();
      for (const index of [-1, 3, 0.5]) {
        expect(() => session.switchTab(index)).toThrow(`Tab index ${index} out of range [0..2]`);
        await expect(session.closeTab(index)).rejects.toThrow('out of range');
      }
      await session.closeTab();
      await session.closeTab();
      await expect(session.closeTab()).rejects.toThrow('Cannot close the last tab');
      await pages[0]!.close();
      expect(() => session.page).toThrow('All pages are closed');
    });

    it('opens at most pool.maxPages tabs, counting only open ones', async () => {
      const session = await start({ pool: { maxPages: 2 } });
      const second = await session.newTab();
      await expect(session.newTab()).rejects.toThrow('Tab limit reached: pool.maxPages is 2');
      expect(contextOf(session).pages()).toHaveLength(2);
      await second.close();
      await session.newTab();
      const wider = await start({ pool: { maxPages: 3 } });
      const opened = await Promise.allSettled([1, 2, 3].map(() => wider.newTab()));
      expect(opened.map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
      expect(wider.tabs).toHaveLength(3);
      for (const maxPages of [0, 1.5]) {
        expect(() => new BrowserSession({ pool: { maxPages } })).toThrow('pool.maxPages');
      }
    });
  });

  describe('cookies', () => {
    let folder: string;

    beforeEach(async () => {
      folder = await mkdtemp(join(tmpdir(), 'cogitator-cookies-'));
    });

    afterEach(async () => {
      await rm(folder, { recursive: true });
    });

    it('sets path / for a domain cookie without one', async () => {
      const session = await start();
      const complete = { name: 'c', value: '3', domain: '.site.test', path: '/app' };
      await session.setCookies([
        { name: 'a', value: '1', domain: '.site.test' },
        { name: 'b', value: '2', domain: 'site.test', path: '/' },
        complete,
      ]);
      expect(await session.getCookies()).toEqual([
        { name: 'a', value: '1', domain: '.site.test', path: '/' },
        { name: 'b', value: '2', domain: 'site.test', path: '/' },
        complete,
      ]);
    });

    it('carries the cookies over to another session through a file', async () => {
      const file = join(folder, 'cookies.json');
      const cookies = [
        { name: 'sid', value: 'ü;=', domain: '.site.test', path: '/', httpOnly: true, expires: 9 },
      ];
      const first = await start({ cookies });
      await writeFile(file, 'an older file', { mode: 0o644 });
      await first.saveCookies(file);
      if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(file, 'utf-8'))).toEqual(cookies);

      const second = await start();
      await second.loadCookies(file);
      expect(await second.getCookies()).toEqual(cookies);
    });

    it('takes only cookies from a file, which must hold an array', async () => {
      const file = join(folder, 'cookies.json');
      const session = await start();
      const valid = [
        { name: 'a', value: '1', domain: '.site.test', path: '/' },
        { name: 'b', value: '', domain: 'site.test', path: '/' },
      ];
      const invalid = [
        42,
        null,
        'text',
        {},
        { name: 'no-value', url: 'https://site.test' },
        { value: 'no-name', url: 'https://site.test' },
        { name: 'no-site', value: 'x' },
      ];
      await writeFile(file, JSON.stringify([...invalid, ...valid]));
      await session.loadCookies(file);
      expect(await session.getCookies()).toEqual(valid);

      await writeFile(file, JSON.stringify(valid[0]));
      await expect(session.loadCookies(file)).rejects.toThrow('must contain a JSON array');
    });
  });
});
