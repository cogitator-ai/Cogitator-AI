import type { Browser, BrowserContext, CDPSession } from 'playwright';
import { clientHintHeaders, type ClientHints } from './client-hints';

export interface UserAgentOverride {
  userAgent: string;
  userAgentMetadata: ClientHints;
  platform?: string;
  acceptLanguage?: string;
}

interface ProtocolMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
}

interface PendingCommand {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

interface PausedRequest {
  requestId: string;
  frameId: string;
  request: { headers: Record<string, string> };
}

interface AttachedTarget {
  sessionId: string;
  targetInfo: { targetId: string; browserContextId?: string };
}

/**
 * A protocol connection of our own inside Playwright's one. Playwright drops the messages of
 * sessions it did not open, so a target it did not attach to cannot be spoken to directly. A
 * session with the browser itself that wraps its messages carries all of them.
 */
class ProtocolTunnel {
  private _lastId = 0;
  private readonly _pending = new Map<number, PendingCommand>();

  private constructor(
    private readonly _carrier: CDPSession,
    private readonly _tunnelId: string,
    onEvent: (method: string, params: unknown) => void
  ) {
    _carrier.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
      if (sessionId !== _tunnelId) return;
      const { id, method, params, result = {}, error } = JSON.parse(message) as ProtocolMessage;
      if (id !== undefined) {
        const command = this._pending.get(id);
        this._pending.delete(id);
        if (error) command?.reject(new Error(error.message));
        else command?.resolve(result);
      } else if (method) {
        onEvent(method, params);
      }
    });
  }

  static async open(
    browser: Browser,
    onEvent: (method: string, params: unknown) => void
  ): Promise<ProtocolTunnel> {
    const carrier = await browser.newBrowserCDPSession();
    const { targetInfo } = await carrier.send('Target.getTargetInfo');
    const { sessionId } = await carrier.send('Target.attachToTarget', {
      targetId: targetInfo.targetId,
      flatten: false,
    });
    return new ProtocolTunnel(carrier, sessionId, onEvent);
  }

  /** Sends a command to the browser, or to the target of a session */
  send(method: string, params: object = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = ++this._lastId;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this._carrier
        .send('Target.sendMessageToTarget', {
          sessionId: this._tunnelId,
          message: JSON.stringify({ id, method, params, sessionId }),
        })
        .catch((error: unknown) => {
          this._pending.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        });
    });
  }

  /** Sends a command whose answer does not matter, its target may be gone by then */
  post(method: string, params: object, sessionId?: string): void {
    this.send(method, params, sessionId).catch(() => undefined);
  }

  async close(): Promise<void> {
    for (const command of this._pending.values()) {
      command.reject(new Error('The protocol tunnel is closed'));
    }
    this._pending.clear();
    await this._carrier.detach();
  }
}

async function contextIdOf(context: BrowserContext): Promise<string | undefined> {
  const [open] = context.pages();
  const page = open ?? (await context.newPage());
  try {
    const session = await context.newCDPSession(page);
    const { targetInfo } = await session.send('Target.getTargetInfo');
    await session.detach();
    return targetInfo.browserContextId;
  } finally {
    if (!open) await page.close();
  }
}

const holdNew = (type: 'page' | 'iframe') => ({
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type }],
});

/**
 * Gives every page of the context, popups and cross-site frames included, a user agent with
 * matching client hints before its first request. Playwright sets the user agent but not the
 * brands, so new pages and frames are held at their start until they have the override.
 *
 * A popup of `window.open` starts as soon as Playwright lets it go, whoever else holds it. So
 * requests for documents wait for the override of their page too, and one that already carries the
 * hints of the plain browser gets the right ones.
 */
export async function overrideUserAgent(
  browser: Browser,
  context: BrowserContext,
  override: UserAgentOverride
): Promise<void> {
  const ownContextId = await contextIdOf(context);
  const hintHeaders = clientHintHeaders(override.userAgentMetadata);
  const ownPages = new Set<string>();
  const adopting = new Map<string, Promise<void>>();

  /**
   * The override of the session that attached last wins, and Playwright may attach after the
   * session that holds the target, so the override gets a session of its own.
   *
   * The browser takes commands in order, so they are sent and not waited for: a page answers only
   * once its document loads, which waits for this to end.
   */
  const adopt = async ({ sessionId: holder, targetInfo }: AttachedTarget): Promise<void> => {
    const { targetId, browserContextId } = targetInfo;
    try {
      if (browserContextId !== ownContextId) return;
      ownPages.add(targetId);
      const attached = await tunnel.send('Target.attachToTarget', { targetId, flatten: true });
      tunnel.post('Emulation.setUserAgentOverride', override, String(attached.sessionId));
      tunnel.post('Target.setAutoAttach', holdNew('iframe'), holder);
    } finally {
      tunnel.post('Runtime.runIfWaitingForDebugger', {}, holder);
    }
  };

  const release = async ({ requestId, frameId, request }: PausedRequest): Promise<void> => {
    await adopting.get(frameId);
    const headers = Object.entries(request.headers).map(([name, value]) => ({
      name,
      value: (ownPages.has(frameId) && hintHeaders.get(name.toLowerCase())) || value,
    }));
    const changed = headers.some(({ name, value }) => value !== request.headers[name]);
    tunnel.post('Fetch.continueRequest', { requestId, ...(changed && { headers }) });
  };

  const tunnel = await ProtocolTunnel.open(browser, (method, params) => {
    if (method === 'Target.attachedToTarget') {
      const target = params as AttachedTarget;
      const { targetId } = target.targetInfo;
      if (adopting.has(targetId)) return;
      const adoption = adopt(target)
        .catch(() => undefined)
        .finally(() => adopting.delete(targetId));
      adopting.set(targetId, adoption);
    } else if (method === 'Target.detachedFromTarget') {
      const { targetId } = params as { targetId?: string };
      if (targetId) ownPages.delete(targetId);
    } else if (method === 'Fetch.requestPaused') {
      void release(params as PausedRequest);
    }
  });
  context.once('close', () => void tunnel.close().catch(() => undefined));

  await Promise.all([
    tunnel.send('Target.setAutoAttach', holdNew('page')),
    tunnel.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }),
  ]);
  await Promise.all(adopting.values());
}
