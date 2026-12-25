export interface BrandVersion {
  brand: string;
  version: string;
}

/** What a browser tells about itself in `Sec-CH-UA` headers and `navigator.userAgentData` */
export interface ClientHints {
  brands: BrandVersion[];
  fullVersionList: BrandVersion[];
  fullVersion: string;
  platform: string;
  platformVersion: string;
  architecture: string;
  bitness: string;
  model: string;
  mobile: boolean;
  wow64: boolean;
  formFactors: string[];
}

type HintedPlatform = Pick<
  ClientHints,
  'platform' | 'platformVersion' | 'architecture' | 'bitness'
>;

const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASE_VERSIONS = ['8', '99', '24'];

/** Places of the made-up brand, Chromium and the product in the list, Chromium picks a row by version */
const BRAND_ORDERS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
] as const;

function processorOf(userAgent: string): Pick<ClientHints, 'architecture' | 'bitness'> {
  if (/\b(?:ARM64|aarch64|armv8l)\b/i.test(userAgent))
    return { architecture: 'arm', bitness: '64' };
  if (/\barm(?:v\d+l?)?\b/i.test(userAgent)) return { architecture: 'arm', bitness: '32' };
  return { architecture: 'x86', bitness: /\bi[3-6]86\b/.test(userAgent) ? '32' : '64' };
}

function hintedPlatform(userAgent: string): HintedPlatform | null {
  if (userAgent.includes('Windows')) {
    return { platform: 'Windows', platformVersion: '19.0.0', ...processorOf(userAgent) };
  }
  const android = /Android (\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(userAgent);
  if (android) {
    const [, major, minor = '0', patch = '0'] = android;
    return {
      platform: 'Android',
      platformVersion: `${major}.${minor}.${patch}`,
      architecture: '',
      bitness: '',
    };
  }
  if (userAgent.includes('Macintosh')) {
    return { platform: 'macOS', platformVersion: '15.6.0', ...processorOf(userAgent) };
  }
  if (/Linux|X11/.test(userAgent)) {
    return { platform: 'Linux', platformVersion: '', ...processorOf(userAgent) };
  }
  return null;
}

function brandList(product: string, major: number, version: string, full: boolean): BrandVersion[] {
  const grease = {
    brand: `Not${GREASE_CHARS[major % GREASE_CHARS.length]}A${GREASE_CHARS[(major + 1) % GREASE_CHARS.length]}Brand`,
    version: `${GREASE_VERSIONS[major % GREASE_VERSIONS.length]}${full ? '.0.0.0' : ''}`,
  };
  const [greaseAt, chromiumAt, productAt] = BRAND_ORDERS[major % BRAND_ORDERS.length];
  const list: BrandVersion[] = [];
  list[greaseAt] = grease;
  list[chromiumAt] = { brand: 'Chromium', version };
  list[productAt] = { brand: product, version };
  return list;
}

/**
 * The client hints Chrome or Edge with this user agent would send. `version` is the full version of
 * the running browser, used when the user agent names the same major version. Returns null for a
 * user agent of a browser without client hints, such as Firefox or Safari.
 */
export function clientHintsFor(userAgent: string, version?: string): ClientHints | null {
  const chrome = /\bChrome\/(\d+)(\.[\d.]+)?/.exec(userAgent);
  const platform = hintedPlatform(userAgent);
  if (!chrome || !platform) return null;

  const major = Number(chrome[1]);
  const fullVersion = version?.startsWith(`${major}.`)
    ? version
    : `${major}${chrome[2] ?? '.0.0.0'}`;
  const product = /\bEdgA?\//.test(userAgent) ? 'Microsoft Edge' : 'Google Chrome';
  const mobile = /\bMobile\b/.test(userAgent);

  return {
    brands: brandList(product, major, String(major), false),
    fullVersionList: brandList(product, major, fullVersion, true),
    fullVersion,
    ...platform,
    model: '',
    mobile,
    wow64: false,
    formFactors: [mobile ? 'Mobile' : 'Desktop'],
  };
}

/** The `Sec-CH-UA` headers with these hints, by lower-case name */
export function clientHintHeaders(hints: ClientHints): Map<string, string> {
  const quoted = (value: string) => `"${value}"`;
  const flag = (value: boolean) => (value ? '?1' : '?0');
  const list = (brands: BrandVersion[]) =>
    brands.map(({ brand, version }) => `${quoted(brand)};v=${quoted(version)}`).join(', ');

  return new Map([
    ['sec-ch-ua', list(hints.brands)],
    ['sec-ch-ua-full-version-list', list(hints.fullVersionList)],
    ['sec-ch-ua-full-version', quoted(hints.fullVersion)],
    ['sec-ch-ua-platform', quoted(hints.platform)],
    ['sec-ch-ua-platform-version', quoted(hints.platformVersion)],
    ['sec-ch-ua-arch', quoted(hints.architecture)],
    ['sec-ch-ua-bitness', quoted(hints.bitness)],
    ['sec-ch-ua-model', quoted(hints.model)],
    ['sec-ch-ua-mobile', flag(hints.mobile)],
    ['sec-ch-ua-wow64', flag(hints.wow64)],
    ['sec-ch-ua-form-factors', hints.formFactors.map(quoted).join(', ')],
  ]);
}

/**
 * An init script for the first document of a popup, which may run before the browser hands the
 * hints to it. Changes nothing where they are already in place.
 */
export function clientHintsScript(hints: ClientHints): string {
  const { fullVersion, ...rest } = hints;
  return `{
  const hints = ${JSON.stringify({ ...rest, uaFullVersion: fullVersion })};
  const data = navigator.userAgentData;
  if (data && JSON.stringify(data.brands) !== JSON.stringify(hints.brands)) {
    const proto = NavigatorUAData.prototype;
    const { mobile, platform } = hints;
    const brands = Object.freeze(hints.brands.map((entry) => Object.freeze(entry)));
    const getHighEntropyValues = proto.getHighEntropyValues;
    Object.defineProperties(proto, {
      brands: { get: () => brands, configurable: true, enumerable: true },
      mobile: { get: () => mobile, configurable: true, enumerable: true },
      platform: { get: () => platform, configurable: true, enumerable: true },
    });
    proto.toJSON = () => ({ brands, mobile, platform });
    proto.getHighEntropyValues = function(names) {
      return getHighEntropyValues.call(this, names).then((values) =>
        Object.fromEntries(Object.entries(values).map(([name, value]) => [name, hints[name] ?? value]))
      );
    };
  }
}`;
}
