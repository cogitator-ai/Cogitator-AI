import type { BrowserContext } from 'playwright';
import type { StealthConfig } from '@cogitator-ai/types';
import { clientHintsFor, clientHintsScript } from './client-hints';
import { getEvasionScripts, platformForUserAgent } from './evasions';
import { overrideUserAgent } from './user-agent-override';
import { getRandomUserAgent } from './user-agents';

export interface StealthContextOptions {
  userAgent?: string;
  locale?: string;
}

export async function applyStealthToContext(
  context: BrowserContext,
  config: StealthConfig,
  options: StealthContextOptions = {}
): Promise<void> {
  const scripts = getEvasionScripts({
    blockWebDriver: config.blockWebDriver,
    fingerprintRandomization: config.fingerprintRandomization,
    userAgent: options.userAgent,
    locale: options.locale,
  });

  for (const script of scripts) {
    await context.addInitScript(script);
  }

  if (config.evasionScripts?.length) {
    for (const script of config.evasionScripts) {
      await context.addInitScript(script);
    }
  }
}

/**
 * Context options for a stealth context. Pass `browser.version()` as `version` so the user agent
 * names the version that really runs.
 */
export function getStealthLaunchOptions(
  config: StealthConfig,
  browser?: 'chromium' | 'firefox' | 'webkit',
  version?: string
): Record<string, unknown> {
  if (config.fingerprintRandomization === false) {
    return {};
  }
  return { userAgent: getRandomUserAgent(browser, version) };
}

/**
 * Makes the client hints of a Chromium context tell the same as its user agent, in headers and in
 * scripts. Pass the user agent the context was created with, and call it before pages open. Does
 * nothing in Firefox and WebKit, or for a user agent of a browser without client hints.
 */
export async function applyClientHints(
  context: BrowserContext,
  options: { userAgent: string; locale?: string }
): Promise<void> {
  const browser = context.browser();
  if (browser?.browserType().name() !== 'chromium') return;

  const { userAgent, locale } = options;
  const userAgentMetadata = clientHintsFor(userAgent, browser.version());
  if (!userAgentMetadata) return;
  await context.addInitScript(clientHintsScript(userAgentMetadata));
  await overrideUserAgent(browser, context, {
    userAgent,
    userAgentMetadata,
    platform: platformForUserAgent(userAgent)?.platform,
    acceptLanguage: locale,
  });
}

export { getEvasionScripts } from './evasions';
export type { EvasionScriptsOptions } from './evasions';
export { humanLikeType, humanLikeClick, humanLikeHover, humanLikeScroll } from './human-like';
export type { HumanLikeClickOptions, HumanLikeHoverOptions } from './human-like';
export { getRandomUserAgent, getAllUserAgents } from './user-agents';
