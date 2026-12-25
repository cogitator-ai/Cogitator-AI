import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext } from 'playwright';
import { clientHintHeaders, clientHintsFor, clientHintsScript } from '../stealth/client-hints';
import { applyClientHints } from '../stealth';
import { getAllUserAgents } from '../stealth/user-agents';

const chrome = (platform: string, version = '153.0.0.0', tail = '') =>
  `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} ${tail}Safari/537.36`;
const WINDOWS = chrome('Windows NT 10.0; Win64; x64');
const VERSION = '153.0.8010.12';

function hintsFor(userAgent: string, version?: string) {
  const hints = clientHintsFor(userAgent, version);
  if (!hints) throw new Error(`No hints for ${userAgent}`);
  return hints;
}

describe('clientHintsFor', () => {
  it('orders the brands and names the made-up one as Chromium does for the version', () => {
    const { brands, fullVersionList, fullVersion } = hintsFor(WINDOWS, VERSION);
    expect(brands).toEqual([
      { brand: 'Google Chrome', version: '153' },
      { brand: 'Not_A Brand', version: '8' },
      { brand: 'Chromium', version: '153' },
    ]);
    expect(fullVersionList).toEqual([
      { brand: 'Google Chrome', version: VERSION },
      { brand: 'Not_A Brand', version: '8.0.0.0' },
      { brand: 'Chromium', version: VERSION },
    ]);
    expect(fullVersion).toBe(VERSION);
  });

  it('has three different brands for every version', () => {
    for (let major = 130; major < 200; major++) {
      const { brands } = hintsFor(chrome('X11; Linux x86_64', `${major}.0.0.0`));
      expect(new Set(brands.map(({ brand }) => brand)).size).toBe(3);
      expect(brands.map(({ brand }) => brand)).toEqual(
        expect.arrayContaining(['Chromium', 'Google Chrome'])
      );
    }
  });

  it('names Edge for an Edge user agent', () => {
    const { brands } = hintsFor(`${WINDOWS} Edg/153.0.0.0`, VERSION);
    expect(brands[0]).toEqual({ brand: 'Microsoft Edge', version: '153' });
    expect(JSON.stringify(brands)).not.toContain('Google Chrome');
  });

  it('keeps to the version of the user agent when another one runs', () => {
    expect(hintsFor(chrome('X11; Linux x86_64', '149.0.0.0'), VERSION)).toMatchObject({
      fullVersion: '149.0.0.0',
      brands: expect.arrayContaining([{ brand: 'Chromium', version: '149' }]),
    });
  });

  it.each([
    [WINDOWS, { platform: 'Windows', platformVersion: '19.0.0', mobile: false }],
    [chrome('Macintosh; Intel Mac OS X 10_15_7'), { platform: 'macOS', mobile: false }],
    [chrome('X11; Linux x86_64'), { platform: 'Linux', platformVersion: '', bitness: '64' }],
    [
      chrome('Linux; Android 14; K', '153.0.0.0', 'Mobile '),
      { platform: 'Android', platformVersion: '14.0.0', mobile: true, formFactors: ['Mobile'] },
    ],
  ])('reads the platform of %s', (userAgent, expected) => {
    expect(hintsFor(userAgent, VERSION)).toMatchObject(expected);
  });

  it.each([
    ['Windows NT 10.0; Win64; x64', 'x86', '64'],
    ['Windows NT 10.0; ARM64', 'arm', '64'],
    ['Windows NT 10.0; Win64; ARM64', 'arm', '64'],
    ['Windows NT 10.0; ARM', 'arm', '32'],
    ['Macintosh; Intel Mac OS X 10_15_7', 'x86', '64'],
    ['X11; Linux aarch64', 'arm', '64'],
    ['X11; Linux armv7l', 'arm', '32'],
    ['X11; Linux i686', 'x86', '32'],
  ])('reads the processor of %s', (platform, architecture, bitness) => {
    expect(hintsFor(chrome(platform), VERSION)).toMatchObject({ architecture, bitness });
  });

  it('has none for browsers without client hints', () => {
    const { firefox, webkit } = getAllUserAgents();
    const ios =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/153.0.0.0 Mobile/15E148 Safari/604.1';
    for (const userAgent of [...firefox, ...webkit, ios, 'MyCustomAgent/1.0']) {
      expect(clientHintsFor(userAgent, VERSION)).toBeNull();
    }
  });
});

describe('clientHintHeaders', () => {
  it('writes the hints as the browser sends them', () => {
    const headers = clientHintHeaders(hintsFor(WINDOWS, VERSION));
    expect(headers.get('sec-ch-ua')).toBe(
      '"Google Chrome";v="153", "Not_A Brand";v="8", "Chromium";v="153"'
    );
    expect(headers.get('sec-ch-ua-platform')).toBe('"Windows"');
    expect(headers.get('sec-ch-ua-mobile')).toBe('?0');
    expect(headers.get('sec-ch-ua-model')).toBe('""');
  });
});

describe('clientHintsScript', () => {
  const run = (brand: string) => {
    const native = vi.fn(async () => ({ uaFullVersion: '1.2.3.4', unknown: 'kept' }));
    class NavigatorUAData {
      get brands() {
        return hintsFor(WINDOWS, VERSION).brands.map((entry) => ({
          ...entry,
          brand: entry.brand.replace('Google Chrome', brand),
        }));
      }
    }
    Object.assign(NavigatorUAData.prototype, { getHighEntropyValues: native });
    const userAgentData = new NavigatorUAData() as NavigatorUAData & {
      platform?: string;
      getHighEntropyValues: (names: string[]) => Promise<Record<string, unknown>>;
    };
    runInContext(
      clientHintsScript(hintsFor(WINDOWS, VERSION)),
      createContext({ NavigatorUAData, navigator: { userAgentData } })
    );
    return { userAgentData, native };
  };

  it('puts the hints in place of those of a headless browser', async () => {
    const { userAgentData } = run('HeadlessChrome');
    expect(JSON.stringify(userAgentData.brands)).toContain('Google Chrome');
    expect(userAgentData.platform).toBe('Windows');
    expect(await userAgentData.getHighEntropyValues(['uaFullVersion'])).toEqual({
      uaFullVersion: VERSION,
      unknown: 'kept',
    });
  });

  it('changes nothing where the hints are in place, or absent', () => {
    const { userAgentData, native } = run('Google Chrome');
    expect(userAgentData.getHighEntropyValues).toBe(native);
    expect(() =>
      runInContext(clientHintsScript(hintsFor(WINDOWS, VERSION)), createContext({ navigator: {} }))
    ).not.toThrow();
  });
});

describe('applyClientHints', () => {
  const contextOf = (name: string) => {
    const newBrowserCDPSession = vi.fn();
    const context = {
      addInitScript: vi.fn(),
      browser: () => ({
        browserType: () => ({ name: () => name }),
        version: () => VERSION,
        newBrowserCDPSession,
      }),
    };
    return { context, newBrowserCDPSession };
  };

  it.each([
    ['firefox', WINDOWS],
    ['webkit', WINDOWS],
    ['chromium', 'MyCustomAgent/1.0'],
  ])('leaves %s with %s alone', async (name, userAgent) => {
    const { context, newBrowserCDPSession } = contextOf(name);
    await applyClientHints(context as unknown as BrowserContext, { userAgent });
    expect(context.addInitScript).not.toHaveBeenCalled();
    expect(newBrowserCDPSession).not.toHaveBeenCalled();
  });
});
