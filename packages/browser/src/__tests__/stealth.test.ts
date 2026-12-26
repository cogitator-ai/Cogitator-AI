import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page } from 'playwright';
import type { StealthConfig } from '@cogitator-ai/types';
import { applyStealthToContext, getStealthLaunchOptions } from '../stealth';
import { clientHintsFor } from '../stealth/client-hints';
import { getEvasionScripts, type EvasionScriptsOptions } from '../stealth/evasions';
import {
  humanLikeClick,
  humanLikeHover,
  humanLikeScroll,
  humanLikeType,
} from '../stealth/human-like';
import { getAllUserAgents, getRandomUserAgent } from '../stealth/user-agents';

/** The parts of a page the evasions change, as an automated Chromium has them */
function browserWindow() {
  const automated = true;
  const platform = 'HeadlessOS';
  class Navigator {
    get webdriver() {
      return automated;
    }
  }
  class NavigatorUAData {
    get platform() {
      return platform;
    }
    async getHighEntropyValues(hints: string[]) {
      return { hints, platform, architecture: 'x86' };
    }
  }
  class WebGLRenderingContext {
    getParameter(param: number) {
      return `native ${param}`;
    }
  }
  class WebGL2RenderingContext extends WebGLRenderingContext {
    override getParameter(param: number) {
      return `native2 ${param}`;
    }
  }
  class Permissions {
    async query({ name }: { name: string }) {
      return { state: `native ${name}` };
    }
  }
  class HTMLCanvasElement {
    data: number[] = [];
    constructor(
      public width = 0,
      public height = 0
    ) {}
    getContext() {
      return {
        drawImage: (from: HTMLCanvasElement) => (this.data = [...from.data]),
        getImageData: () => ({ data: [...this.data] }),
        putImageData: (image: { data: number[] }) => (this.data = image.data),
      };
    }
    toDataURL(type?: string) {
      return `${type}:${this.data.join()}`;
    }
  }
  const window = {
    Navigator,
    NavigatorUAData,
    WebGLRenderingContext,
    WebGL2RenderingContext,
    Permissions,
    PermissionStatus: class {},
    PluginArray: class {},
    Plugin: class {},
    HTMLCanvasElement,
    document: { createElement: () => new HTMLCanvasElement() },
    window: {} as { chrome?: { runtime?: object; own?: boolean } },
  };
  return { ...window, navigator: new Navigator() as unknown as globalThis.Navigator };
}

function evade(options?: EvasionScriptsOptions, window = browserWindow()) {
  createContext(window);
  for (const script of getEvasionScripts(options)) runInContext(script, window);
  return window;
}

const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/138.0.0.0';

describe('evasions', () => {
  it('hide the automation flag, on the prototype where a browser has it', () => {
    const { navigator } = evade();
    expect(navigator.webdriver).toBe(false);
    expect(Object.keys(navigator)).toEqual([]);
  });

  it('list the plugins of Chrome', () => {
    const { navigator, PluginArray, Plugin } = evade();
    expect(navigator.plugins).toHaveLength(3);
    expect(navigator.plugins).toBeInstanceOf(PluginArray);
    expect(navigator.plugins[0]).toBeInstanceOf(Plugin);
    expect(navigator.plugins[0]).toMatchObject({
      name: 'Chrome PDF Plugin',
      filename: 'internal-pdf-viewer',
    });
  });

  it('answer the notification permission a person would have, and leave the others', async () => {
    const { Permissions, PermissionStatus } = evade();
    const status = await new Permissions().query({ name: 'notifications' });
    expect(status.state).toBe('denied');
    expect(status).toBeInstanceOf(PermissionStatus);
    expect(await new Permissions().query({ name: 'camera' })).toEqual({ state: 'native camera' });
  });

  it('name a graphics card, and leave the other parameters', () => {
    const { WebGLRenderingContext, WebGL2RenderingContext } = evade();
    for (const [context, native] of [
      [new WebGLRenderingContext(), 'native 1'],
      [new WebGL2RenderingContext(), 'native2 1'],
    ] as const) {
      expect(context.getParameter(37445)).toBe('Intel Inc.');
      expect(context.getParameter(37446)).toBe('Intel Iris OpenGL Engine');
      expect(context.getParameter(1)).toBe(native);
    }
  });

  it('add window.chrome only where it is missing', () => {
    expect(evade().window.chrome).toHaveProperty('runtime');
    const window = browserWindow();
    window.window.chrome = { own: true };
    expect(evade({}, window).window.chrome).toEqual({ own: true });
  });

  it('change the canvas by at most 1 per colour, the same way each time, never the alpha', () => {
    const { HTMLCanvasElement } = evade();
    const canvas = new HTMLCanvasElement(10, 10);
    canvas.data = Array.from({ length: 400 }, (_, i) => (i % 4 === 3 ? 200 : (i * 7) % 256));
    const original = [...canvas.data];

    const url = canvas.toDataURL('image/png');
    expect(canvas.toDataURL('image/png')).toBe(url);
    expect(canvas.data).toEqual(original);
    const [type, pixels] = url.split(':');
    expect(type).toBe('image/png');
    const change = pixels!.split(',').map((value, i) => Number(value) - original[i]!);
    expect(new Set(change)).toEqual(new Set([-1, 0, 1]));
    expect(change.filter((_, i) => i % 4 === 3).every((value) => value === 0)).toBe(true);
    expect(pixels!.split(',').every((value) => Number(value) >= 0 && Number(value) <= 255)).toBe(
      true
    );

    const elsewhere = new (evade().HTMLCanvasElement)(10, 10);
    elsewhere.data = [...original];
    expect(elsewhere.toDataURL('image/png')).not.toBe(url);
    expect(new HTMLCanvasElement().toDataURL('image/png')).toBe('image/png:');
  });

  it.each([
    [undefined, ['en-US', 'en']],
    ['fr-CA', ['fr-CA', 'fr']],
    ['ja', ['ja']],
  ])('for the locale %s list the languages %j', (locale, languages) => {
    const { navigator } = evade({ locale });
    expect(navigator.languages).toEqual(languages);
    expect(navigator.languages).toBe(navigator.languages);
  });

  it.each([
    [WINDOWS, 'Win32', 'Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15', 'MacIntel', 'macOS'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Firefox/140.0', 'Linux x86_64', 'Linux'],
    ['Mozilla/5.0 (Linux; Android 14; K) Chrome/138.0.0.0 Mobile', 'Linux armv8l', 'Android'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X)', 'iPhone', 'iOS'],
    ['Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X)', 'iPad', 'iOS'],
  ])('make navigator.platform agree with %s', async (userAgent, platform, uaPlatform) => {
    const { navigator, NavigatorUAData } = evade({ userAgent });
    expect(navigator.platform).toBe(platform);
    const data = new NavigatorUAData();
    expect(data.platform).toBe(uaPlatform);
    expect(await data.getHighEntropyValues(['architecture'])).toEqual({
      hints: ['architecture'],
      architecture: 'x86',
      platform: uaPlatform,
    });
  });

  it('name the same platform as the client hints of every random user agent', () => {
    for (const userAgent of getAllUserAgents().chromium) {
      const { NavigatorUAData } = evade({ userAgent });
      expect(new NavigatorUAData().platform).toBe(clientHintsFor(userAgent)!.platform);
    }
  });

  it('leave the platform alone for a user agent that names none', () => {
    for (const userAgent of [undefined, 'MyCustomAgent/1.0']) {
      expect(evade({ userAgent }).navigator.platform).toBeUndefined();
    }
  });

  it('run where a browser lacks the optional interfaces', () => {
    const window: Record<string, unknown> = browserWindow();
    for (const name of [
      'NavigatorUAData',
      'WebGL2RenderingContext',
      'Permissions',
      'PermissionStatus',
      'PluginArray',
      'Plugin',
    ]) {
      window[name] = undefined;
    }
    const { navigator } = evade({ userAgent: WINDOWS }, window as never);
    expect(navigator.plugins).toHaveLength(3);
    expect(navigator.platform).toBe('Win32');
  });
});

describe('applyStealthToContext', () => {
  async function applied(config: StealthConfig) {
    const scripts: string[] = [];
    const context = { addInitScript: async (script: string) => void scripts.push(script) };
    await applyStealthToContext(context as never, config, { userAgent: WINDOWS, locale: 'ja' });
    const window = createContext(browserWindow());
    for (const script of scripts) runInContext(script, window);
    return window as ReturnType<typeof browserWindow> & { order?: string };
  }

  it('hides the automation and disguises the fingerprint by default', async () => {
    const { navigator } = await applied({});
    expect(navigator.webdriver).toBe(false);
    expect(navigator.platform).toBe('Win32');
    expect(navigator.languages).toEqual(['ja']);
  });

  it('leaves out what the config turns off', async () => {
    const fingerprintOnly = await applied({ blockWebDriver: false });
    expect(fingerprintOnly.navigator.webdriver).toBe(true);
    expect(fingerprintOnly.navigator.platform).toBe('Win32');
    const webdriverOnly = await applied({ fingerprintRandomization: false });
    expect(webdriverOnly.navigator.webdriver).toBe(false);
    expect(webdriverOnly.navigator.platform).toBeUndefined();
    expect(webdriverOnly.navigator.plugins).toBeUndefined();
  });

  it('runs scripts of the config last and in order', async () => {
    const { order } = await applied({
      evasionScripts: ['var order = navigator.platform;', 'order += " then this";'],
    });
    expect(order).toBe('Win32 then this');
  });
});

describe('user agents', () => {
  it('are of desktop browsers, to match the desktop viewport', () => {
    const { chromium, firefox, webkit } = getAllUserAgents();
    expect([chromium.length, firefox.length, webkit.length]).toEqual([5, 3, 1]);
    for (const userAgent of [...chromium, ...firefox, ...webkit]) {
      expect(userAgent).toMatch(/^Mozilla\/5\.0 \((Windows|Macintosh|X11)/);
      expect(userAgent).not.toMatch(/Mobile|iPhone|iPad|Android/);
    }
  });

  it('come from the whole list of the browser, Chromium by default', () => {
    const random = vi.spyOn(Math, 'random');
    const { chromium } = getAllUserAgents();
    const picked = chromium.map((_, i) => {
      random.mockReturnValueOnce(i / chromium.length);
      return getRandomUserAgent();
    });
    random.mockRestore();
    expect(picked).toEqual(chromium);
  });

  it.each([
    ['chromium', '161.0.9001.7', /Chrome\/161\.0\.0\.0 Safari\/537\.36( Edg\/161\.0\.0\.0)?$/],
    ['firefox', '162.0.1', /; rv:162\.0\) Gecko\/20100101 Firefox\/162\.0$/],
    ['webkit', '27.1', / Version\/27\.1 Safari\/605\.1\.15$/],
    ['webkit', '27', / Version\/27\.0 Safari\/605\.1\.15$/],
  ] as const)('names the given %s version %s', (browser, version, expected) => {
    for (let i = 0; i < 30; i++) {
      expect(getRandomUserAgent(browser, version)).toMatch(expected);
    }
  });

  it.each(['', 'unknown'])('falls back to the default version for %j', (version) => {
    expect(getAllUserAgents().chromium).toContain(getRandomUserAgent('chromium', version));
  });

  it('keeps the default versions close to the browsers Playwright installs', () => {
    const fromHere = createRequire(import.meta.url);
    const fromPlaywright = createRequire(fromHere.resolve('playwright/package.json'));
    const core = dirname(fromPlaywright.resolve('playwright-core/package.json'));
    const { browsers } = JSON.parse(readFileSync(join(core, 'browsers.json'), 'utf-8')) as {
      browsers: Array<{ name: string; browserVersion?: string }>;
    };

    const patterns = {
      chromium: /Chrome\/(\d+)/,
      firefox: /Firefox\/(\d+)/,
      webkit: /Version\/(\d+)/,
    };
    for (const browser of ['chromium', 'firefox', 'webkit'] as const) {
      const installed = parseInt(
        browsers.find((entry) => entry.name === browser)?.browserVersion ?? '',
        10
      );
      const named = Number(patterns[browser].exec(getRandomUserAgent(browser))?.[1]);
      expect(installed - named).toBeLessThanOrEqual(10);
      expect(named).toBeLessThanOrEqual(installed);
    }
  });

  it('are left as they are without fingerprint randomization', () => {
    expect(getStealthLaunchOptions({ fingerprintRandomization: false })).toEqual({});
    expect(getStealthLaunchOptions({}, 'firefox', '162.0.1').userAgent).toContain('Firefox/162.0');
  });
});

describe('human-like input', () => {
  type Move = [x: number, y: number];

  function createPage(
    box: { x: number; y: number; width: number; height: number } | null = {
      x: 100,
      y: 200,
      width: 60,
      height: 8,
    }
  ) {
    const log: Array<[action: string, ...details: unknown[]]> = [];
    const record =
      (action: string) =>
      async (...details: unknown[]) =>
        void log.push([action, ...details]);
    const locator = {
      first: () => locator,
      scrollIntoViewIfNeeded: record('scrollIntoView'),
      boundingBox: async () => box,
      click: record('locator.click'),
      hover: record('locator.hover'),
    };
    const page = {
      locator: () => locator,
      viewportSize: () => ({ width: 1000, height: 800 }),
      click: record('page.click'),
      keyboard: { type: record('key') },
      mouse: { move: record('move'), click: record('click'), wheel: record('wheel') },
    };
    return {
      page: page as unknown as Page,
      locator: locator as never,
      of: (action: string) => log.filter(([name]) => name === action).map(([, ...rest]) => rest),
      log,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Runs the action through, and tells how long a person would have waited for it */
  async function timed(action: Promise<void>): Promise<number> {
    const start = Date.now();
    await vi.runAllTimersAsync();
    await action;
    return Date.now() - start;
  }

  it('types key by key, 50 to 150 ms apart', async () => {
    const { page, log } = createPage();
    const elapsed = await timed(humanLikeType(page, '#name', 'Añ!'));
    expect(log).toEqual([
      ['page.click', '#name'],
      ['key', 'A'],
      ['key', 'ñ'],
      ['key', '!'],
    ]);
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThanOrEqual(450);
  });

  it.each([0, 0.5, 0.999999])(
    'clicks inside the element after moving there (random %d)',
    async (random) => {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      const { page, log, of } = createPage();
      const elapsed = await timed(humanLikeClick(page, '#buy', { button: 'right', clickCount: 2 }));

      expect(log[0]).toEqual(['scrollIntoView']);
      const moves = of('move') as Move[];
      expect(moves.length).toBeGreaterThanOrEqual(15);
      expect(moves.length).toBeLessThanOrEqual(25);
      const [[x, y, options]] = of('click') as [[number, number, Record<string, number>]];
      expect([x, y]).toEqual([
        expect.closeTo(130 + (random * 2 - 1) * 3, 5),
        expect.closeTo(204 + (random * 2 - 1) * 2, 5),
      ]);
      expect(moves.at(-1)).toEqual([expect.closeTo(x, 5), expect.closeTo(y, 5)]);
      expect(options).toMatchObject({ button: 'right', clickCount: 2 });
      expect(options.delay).toBeGreaterThanOrEqual(40);
      expect(options.delay).toBeLessThanOrEqual(110);
      expect(elapsed).toBeGreaterThanOrEqual(15 * 5 + 30);
    }
  );

  it('starts inside the viewport, then where the mouse was left, or where it is told', async () => {
    const { page, of, locator } = createPage();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    await timed(humanLikeClick(page, locator, { position: { x: 5, y: 6 } }));
    const first = of('move') as Move[];
    expect(first.at(-1)).toEqual([105, 206]);
    expect(first[0]![0]).toBeGreaterThan(450);
    expect(first[0]![1]).toBeGreaterThan(350);

    await timed(humanLikeHover(page, locator, { position: { x: 5, y: 6 } }));
    const second = (of('move') as Move[]).slice(first.length);
    for (const [x, y] of second) {
      expect([x, y]).toEqual([expect.closeTo(105, 5), expect.closeTo(206, 5)]);
    }

    await timed(humanLikeHover(page, locator, { from: { x: 900, y: 206 } }));
    const third = (of('move') as Move[]).slice(first.length + second.length);
    expect(third[0]![0]).toBeGreaterThan(800);
    expect(of('click')).toHaveLength(1);
  });

  it('leaves an element without a box to Playwright, whose error tells what is wrong', async () => {
    const { page, of } = createPage(null);
    const position = { x: 1, y: 2 };
    await timed(humanLikeClick(page, '#hidden', { button: 'left', clickCount: 1, position }));
    await timed(humanLikeHover(page, '#hidden', { position }));
    expect(of('locator.click')).toEqual([[{ button: 'left', clickCount: 1, position }]]);
    expect(of('locator.hover')).toEqual([[{ position }]]);
    expect(of('move')).toEqual([]);
  });

  it.each([
    ['down', 0, 1],
    ['up', 0, -1],
    ['right', 1, 0],
    ['left', -1, 0],
  ] as const)('scrolls %s in 3 to 8 steps', async (direction, signX, signY) => {
    const { page, of } = createPage();
    await timed(humanLikeScroll(page, direction, 600));
    const wheels = of('wheel') as Move[];
    expect(wheels.length).toBeGreaterThanOrEqual(3);
    expect(wheels.length).toBeLessThanOrEqual(8);
    const total = (axis: 0 | 1) => wheels.reduce((sum, wheel) => sum + wheel[axis], 0);
    for (const [axis, sign] of [
      [0, signX],
      [1, signY],
    ] as const) {
      if (sign === 0) expect(total(axis)).toBe(0);
      else expect(Math.abs(total(axis) - sign * 600)).toBeLessThanOrEqual(80);
      expect(wheels.every((wheel) => wheel[axis] * sign >= 0)).toBe(true);
    }
  });
});
