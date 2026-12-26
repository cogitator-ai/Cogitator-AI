import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { Browser, BrowserContext } from 'playwright';
import { applyClientHints } from '../stealth';
import { FakeBrowserProtocol } from './fake-playwright';

const WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';

async function setup() {
  const protocol = new FakeBrowserProtocol();
  const context = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const pages: string[] = [];
  Object.assign(context, {
    addInitScript: async () => undefined,
    browser: () => browser,
    pages: () => [],
    newPage: async () => {
      pages.push('open');
      return { close: async () => pages.push('closed') };
    },
    newCDPSession: async () => ({
      send: async () => ({ targetInfo: { browserContextId: 'own' } }),
      detach: async () => undefined,
    }),
  });
  const browser = {
    browserType: () => ({ name: () => 'chromium' }),
    version: () => '153.0.8010.12',
    newBrowserCDPSession: async () => protocol,
  } as unknown as Browser;
  await applyClientHints(context as unknown as BrowserContext, {
    userAgent: WINDOWS,
    locale: 'de-DE',
  });
  return { protocol, context, pages, before: await protocol.taken() };
}

describe('the user agent override of a Chromium context', () => {
  it('holds new pages and the requests for their documents, and leaves no page behind', async () => {
    const { before, pages } = await setup();
    expect(before).toEqual([
      {
        method: 'Target.setAutoAttach',
        params: {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [{ type: 'page' }],
        },
      },
      {
        method: 'Fetch.enable',
        params: { patterns: [{ urlPattern: '*', resourceType: 'Document' }] },
      },
    ]);
    expect(pages).toEqual(['open', 'closed']);
  });

  it('overrides a page of the context, in a session of its own, before the page runs', async () => {
    const { protocol } = await setup();
    protocol.attach('page');
    const commands = await protocol.taken();
    expect(commands.map(({ method, sessionId }) => [method, sessionId])).toEqual([
      ['Target.attachToTarget', undefined],
      ['Emulation.setUserAgentOverride', 'override-of-page'],
      ['Target.setAutoAttach', 'holder-of-page'],
      ['Runtime.runIfWaitingForDebugger', 'holder-of-page'],
    ]);
    expect(commands[1]!.params).toMatchObject({
      userAgent: WINDOWS,
      platform: 'Win32',
      acceptLanguage: 'de-DE',
      userAgentMetadata: { platform: 'Windows', fullVersion: '153.0.8010.12', mobile: false },
    });
    expect(commands[2]!.params).toMatchObject({ filter: [{ type: 'iframe' }] });
  });

  it('lets pages of other contexts run as they are', async () => {
    const { protocol } = await setup();
    protocol.attach('foreign', 'other');
    protocol.request('foreign', { 'sec-ch-ua-platform': '"macOS"' });
    expect(await protocol.taken()).toEqual([
      {
        method: 'Runtime.runIfWaitingForDebugger',
        params: {},
        sessionId: 'holder-of-foreign',
      },
      { method: 'Fetch.continueRequest', params: { requestId: 'request-of-foreign' } },
    ]);
  });

  it('lets a page run that it could not override, so that it does not hang', async () => {
    const { protocol } = await setup();
    protocol.fail.add('Target.attachToTarget');
    protocol.attach('gone');
    protocol.request('gone', {});
    expect((await protocol.taken()).map(({ method }) => method)).toEqual([
      'Target.attachToTarget',
      'Runtime.runIfWaitingForDebugger',
      'Fetch.continueRequest',
    ]);
  });

  it('holds the request of a popup for the override, then corrects its hints', async () => {
    const { protocol } = await setup();
    protocol.hold.add('Target.attachToTarget');
    protocol.attach('popup');
    protocol.attach('popup');
    protocol.request('popup', {
      'Sec-CH-UA-Platform': '"HeadlessOS"',
      'sec-ch-ua-mobile': '?0',
      Accept: 'text/html',
    });
    expect((await protocol.taken()).map(({ method }) => method)).toEqual(['Target.attachToTarget']);

    protocol.held.splice(0).forEach((answer) => answer());
    const commands = await protocol.taken();
    expect(commands.at(-1)).toEqual({
      method: 'Fetch.continueRequest',
      params: {
        requestId: 'request-of-popup',
        headers: [
          { name: 'Sec-CH-UA-Platform', value: '"Windows"' },
          { name: 'sec-ch-ua-mobile', value: '?0' },
          { name: 'Accept', value: 'text/html' },
        ],
      },
    });
  });

  it('leaves a request alone whose hints are right, and one of a page that is gone', async () => {
    const { protocol } = await setup();
    protocol.attach('page');
    await protocol.taken();
    protocol.request('page', { 'sec-ch-ua-platform': '"Windows"' });
    protocol.message({ method: 'Target.detachedFromTarget', params: { targetId: 'page' } });
    protocol.message({ method: 'Target.detachedFromTarget', params: {} });
    await protocol.taken();
    protocol.request('page', { 'sec-ch-ua-platform': '"macOS"' });
    const [late] = await protocol.taken();
    expect(late!.params).toEqual({ requestId: 'request-of-page' });
  });

  it('ignores messages of other protocol sessions', async () => {
    const { protocol } = await setup();
    protocol.message({ method: 'Fetch.requestPaused', params: {} }, 'someone-else');
    expect(await protocol.taken()).toEqual([]);
  });

  it('closes its protocol session with the context, also while a page is being adopted', async () => {
    const { protocol, context } = await setup();
    protocol.hold.add('Target.attachToTarget');
    protocol.attach('page');
    await protocol.taken();
    context.emit('close');
    await protocol.taken();
    expect(protocol.detached).toBe(true);
  });
});
