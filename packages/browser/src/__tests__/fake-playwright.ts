import { EventEmitter } from 'node:events';

type Options = Record<string, unknown>;
type RouteHandler = (route: unknown) => Promise<void>;

interface Command {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/** The browser's end of the protocol: takes the commands, answers them and sends events */
export class FakeBrowserProtocol extends EventEmitter {
  readonly commands: Command[] = [];
  readonly held: Array<() => void> = [];
  detached = false;
  /** Methods whose answer waits until `held` is called, and those that fail */
  hold = new Set<string>();
  fail = new Set<string>();

  async send(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'browser' } };
    if (method === 'Target.attachToTarget') return { sessionId: 'tunnel' };
    if (this.detached) throw new Error('Session closed');
    const { id, ...command } = JSON.parse(params.message as string) as Command & { id: number };
    this.commands.push(command);
    const answer = () =>
      this.message(
        this.fail.has(command.method)
          ? { id, error: { message: 'No target with given id' } }
          : { id, result: { sessionId: `override-of-${String(command.params.targetId)}` } }
      );
    if (this.hold.has(command.method)) this.held.push(answer);
    else queueMicrotask(answer);
    return {};
  }

  async detach(): Promise<void> {
    this.detached = true;
  }

  message(message: object, sessionId = 'tunnel'): void {
    this.emit('Target.receivedMessageFromTarget', { sessionId, message: JSON.stringify(message) });
  }

  attach(targetId: string, browserContextId = 'own'): void {
    this.message({
      method: 'Target.attachedToTarget',
      params: { sessionId: `holder-of-${targetId}`, targetInfo: { targetId, browserContextId } },
    });
  }

  request(frameId: string, headers: Record<string, string>): void {
    this.message({
      method: 'Fetch.requestPaused',
      params: { requestId: `request-of-${frameId}`, frameId, request: { headers } },
    });
  }

  /** The commands since the last call, once the work under way is done */
  async taken(): Promise<Command[]> {
    await new Promise((resolve) => setImmediate(resolve));
    return this.commands.splice(0);
  }
}

export class FakePage {
  readonly visited: Array<[url: string, options: unknown]> = [];
  private closed = false;

  constructor(readonly context: FakeContext) {}

  async goto(url: string, options?: unknown): Promise<void> {
    if (url.includes('unreachable')) throw new Error(`net::ERR_NAME_NOT_RESOLVED at ${url}`);
    this.visited.push([url, options]);
  }

  isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export class FakeContext extends EventEmitter {
  readonly opened: FakePage[] = [];
  readonly initScripts: string[] = [];
  readonly routes: Array<[pattern: string, handler: RouteHandler]> = [];
  readonly timeouts: { navigation?: number; action?: number } = {};
  jar: Options[] = [];
  closed = false;

  constructor(
    readonly options: Options,
    private readonly owner: FakeBrowser | null
  ) {
    super();
  }

  browser(): FakeBrowser | null {
    return this.owner;
  }

  pages(): FakePage[] {
    return this.opened.filter((page) => !page.isClosed());
  }

  /** Like Playwright, tells of the page before the call that opened it returns */
  async newPage(): Promise<FakePage> {
    await new Promise((resolve) => setImmediate(resolve));
    const page = new FakePage(this);
    this.opened.push(page);
    this.emit('page', page);
    return page;
  }

  async newCDPSession() {
    return {
      send: async () => ({ targetInfo: { browserContextId: 'own' } }),
      detach: async () => undefined,
    };
  }

  async addCookies(cookies: Options[]): Promise<void> {
    this.jar.push(...cookies);
  }

  async cookies(): Promise<Options[]> {
    return [...this.jar];
  }

  async addInitScript(script: string): Promise<void> {
    this.initScripts.push(script);
  }

  async route(pattern: string, handler: RouteHandler): Promise<void> {
    this.routes.push([pattern, handler]);
  }

  setDefaultNavigationTimeout(ms: number): void {
    this.timeouts.navigation = ms;
  }

  setDefaultTimeout(ms: number): void {
    this.timeouts.action = ms;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.all(this.opened.map((page) => page.close()));
    this.emit('close');
  }
}

export class FakeBrowser {
  readonly contexts: FakeContext[] = [];
  readonly protocol = new FakeBrowserProtocol();
  closes = 0;

  constructor(
    readonly engine: string,
    readonly options: Options
  ) {}

  version(): string {
    return '147.0.7727.15';
  }

  browserType(): { name: () => string } {
    return { name: () => this.engine };
  }

  async newBrowserCDPSession(): Promise<FakeBrowserProtocol> {
    return this.protocol;
  }

  async newContext(options: Options): Promise<FakeContext> {
    if (options.locale === 'xx-broken') throw new Error('Unsupported locale');
    const context = new FakeContext(options, this);
    this.contexts.push(context);
    return context;
  }

  async close(): Promise<void> {
    this.closes++;
    await Promise.all(this.contexts.map((context) => context.close()));
  }
}

/** What was launched through the fake `playwright` module, to see that all of it is closed */
export const launched: { browsers: FakeBrowser[]; profiles: Array<[string, FakeContext]> } = {
  browsers: [],
  profiles: [],
};

const launcher = (engine: string) => ({
  async launch(options: Options): Promise<FakeBrowser> {
    const browser = new FakeBrowser(engine, options);
    launched.browsers.push(browser);
    return browser;
  },
  async launchPersistentContext(profile: string, options: Options): Promise<FakeContext> {
    const context = new FakeContext(options, null);
    await context.newPage();
    launched.profiles.push([profile, context]);
    return context;
  },
});

export const chromium = launcher('chromium');
export const firefox = launcher('firefox');
export const webkit = launcher('webkit');
