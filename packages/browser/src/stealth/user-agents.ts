type BrowserEngine = 'chromium' | 'firefox' | 'webkit';

const DEFAULT_VERSIONS: Record<BrowserEngine, string> = {
  chromium: '153',
  firefox: '155',
  webkit: '26.6',
};

const CHROMIUM_PLATFORMS = [
  'Windows NT 10.0; Win64; x64',
  'Macintosh; Intel Mac OS X 10_15_7',
  'X11; Linux x86_64',
];
const EDGE_PLATFORMS = CHROMIUM_PLATFORMS.slice(0, 2);
const FIREFOX_PLATFORMS = [
  'Windows NT 10.0; Win64; x64',
  'Macintosh; Intel Mac OS X 10.15',
  'X11; Linux x86_64',
];

function chromiumUserAgent(platform: string, major: string): string {
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function userAgentsFor(browser: BrowserEngine, version?: string): string[] {
  const known = version && /^\d/.test(version) ? version : DEFAULT_VERSIONS[browser];
  const [major, minor = '0'] = known.split('.');

  switch (browser) {
    case 'chromium':
      return [
        ...CHROMIUM_PLATFORMS.map((platform) => chromiumUserAgent(platform, major)),
        ...EDGE_PLATFORMS.map(
          (platform) => `${chromiumUserAgent(platform, major)} Edg/${major}.0.0.0`
        ),
      ];
    case 'firefox':
      return FIREFOX_PLATFORMS.map(
        (platform) => `Mozilla/5.0 (${platform}; rv:${major}.0) Gecko/20100101 Firefox/${major}.0`
      );
    case 'webkit':
      return [
        `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${major}.${minor} Safari/605.1.15`,
      ];
  }
}

/**
 * Picks a desktop user agent for the browser type. Pass `browser.version()` so it names the
 * version that really runs: a site can read that version from client hints and compare.
 */
export function getRandomUserAgent(browser: BrowserEngine = 'chromium', version?: string): string {
  const agents = userAgentsFor(browser, version);
  return agents[Math.floor(Math.random() * agents.length)];
}

export function getAllUserAgents(): Record<BrowserEngine, string[]> {
  return {
    chromium: userAgentsFor('chromium'),
    firefox: userAgentsFor('firefox'),
    webkit: userAgentsFor('webkit'),
  };
}
