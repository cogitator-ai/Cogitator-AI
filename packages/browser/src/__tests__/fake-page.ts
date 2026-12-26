import type { BrowserSessionConfig, StealthConfig } from '@cogitator-ai/types';
import type { BrowserSession } from '../session';

export type Call = [action: string, ...details: unknown[]];

export const toolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

/**
 * A page where an element is there if its selector is a key of `elements`, whose value is how many
 * there are. It keeps what was done to it in `calls`, in order.
 */
export class FakePage {
  readonly calls: Call[] = [];
  /** What an action fails with, by its name */
  readonly failures: Record<string, Error> = {};
  box: { x: number; y: number; width: number; height: number } | null = null;
  image = Buffer.from('image');
  aria = '';

  readonly keyboard = { press: this.action('press') };
  readonly click = this.action('click');
  readonly fill = this.action('fill');
  readonly type = this.action('type');
  readonly hover = this.action('hover');
  readonly dragAndDrop = this.action('dragAndDrop');
  readonly setInputFiles = this.action('setInputFiles');
  readonly selectOption = this.action('selectOption', ['selected']);
  readonly waitForURL = this.action('waitForURL');
  readonly waitForSelector = this.action('waitForSelector');
  readonly reload = this.action('reload');
  response: { status: () => number } | null = { status: () => 200 };

  constructor(readonly elements: Record<string, number> = {}) {}

  private action<T>(name: string, result?: T) {
    return async (...details: unknown[]): Promise<T | undefined> => {
      this.calls.push([name, ...details]);
      if (this.failures[name]) throw this.failures[name];
      return result;
    };
  }

  async goto(...details: unknown[]) {
    this.calls.push(['goto', ...details]);
    return this.response;
  }

  async goBack() {
    return this.response;
  }

  async goForward() {
    return this.response;
  }

  url(): string {
    return 'https://site.test/now';
  }

  async title(): Promise<string> {
    return 'Now';
  }

  viewportSize() {
    return { width: 1280, height: 720 };
  }

  async screenshot(options: object): Promise<Buffer> {
    this.calls.push(['screenshot', options]);
    return this.image;
  }

  /** Runs the function the way a browser does, against the globals the test has put in place */
  async evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T> {
    return fn(arg);
  }

  async content(): Promise<string> {
    return '<html>page</html>';
  }

  async innerHTML(selector: string): Promise<string> {
    return `inner of ${selector}`;
  }

  locator(selector: string, nth?: number): FakeLocator {
    return new FakeLocator(this, selector, nth);
  }

  getByRole(role: string, { name }: { name: string }): FakeLocator {
    return this.locator(`${role}:${name}`);
  }

  getByText(text: string, { exact }: { exact: boolean }): FakeLocator {
    return this.locator(`${exact ? 'exact text' : 'text'}:${text}`);
  }

  /** The first element there under a label the expression matches */
  getByLabel(label: string | RegExp): FakeLocator {
    if (typeof label === 'string') return this.locator(`label:${label}`);
    const known = Object.keys(this.elements).find(
      (key) => key.startsWith('label:') && label.test(key.slice('label:'.length))
    );
    return this.locator(known ?? `label:${String(label)}`);
  }

  getByPlaceholder(placeholder: string): FakeLocator {
    return this.locator(`placeholder:${placeholder}`);
  }

  session(stealth: StealthConfig | null = null, config: BrowserSessionConfig = {}): BrowserSession {
    return {
      config,
      page: this,
      stealthEnabled: stealth !== null,
      stealthConfig: stealth,
      assertRobotsAllow: async (url: string) => {
        if (url.includes('disallowed')) throw new Error(`robots.txt does not allow ${url}`);
      },
    } as unknown as BrowserSession;
  }
}

export class FakeLocator {
  constructor(
    private readonly page: FakePage,
    readonly selector: string,
    readonly index?: number
  ) {}

  /** The selector, with the place of the element among those it matches */
  toString(): string {
    return this.index === undefined ? this.selector : `${this.selector}[${this.index}]`;
  }

  async count(): Promise<number> {
    if (/^[^:]*!/.test(this.selector)) throw new Error(`Unexpected token in ${this.selector}`);
    return this.page.elements[this.selector] ?? 0;
  }

  first(): FakeLocator {
    return this.nth(0);
  }

  /** Labels are only of controls here, so what both match is what the label names */
  and(other: FakeLocator): FakeLocator {
    return other;
  }

  nth(index: number): FakeLocator {
    return this.page.locator(this.selector, index);
  }

  private async act(name: string, ...details: unknown[]): Promise<void> {
    this.page.calls.push([name, String(this), ...details]);
    if (this.page.failures[name]) throw this.page.failures[name];
  }

  readonly click = (...details: unknown[]) => this.act('click', ...details);
  readonly fill = (value: string) => this.act('fill', value);
  readonly pressSequentially = (value: string, options: unknown) =>
    this.act('pressSequentially', value, options);
  readonly check = () => this.act('check');
  readonly uncheck = () => this.act('uncheck');
  readonly selectOption = (value: unknown) => this.act('selectOption', value);

  async screenshot(options: object): Promise<Buffer> {
    await this.act('screenshot', options);
    return this.page.image;
  }

  async boundingBox() {
    return this.page.box;
  }

  async ariaSnapshot(): Promise<string> {
    return this.page.aria;
  }

  async evaluate<T, A>(fn: (element: unknown, arg: A) => T, arg: A): Promise<T> {
    return fn(
      {
        outerHTML: `outer of ${String(this)}`,
        textContent: `text of ${String(this)}`,
        scrollBy: (x: number, y: number) => this.page.calls.push(['scrollBy', String(this), x, y]),
      },
      arg
    );
  }
}
