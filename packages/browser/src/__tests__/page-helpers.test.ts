import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ElementHandle, Page } from 'playwright';
import {
  elementToInfo,
  getAccessibilityTree,
  getReadableText,
  parseAriaSnapshot,
} from '../utils/page-helpers';
import { FakePage } from './fake-page';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getReadableText', () => {
  class FakeHTMLElement {
    constructor(readonly innerText: string) {}
  }

  const read = (selector?: string) => getReadableText(new FakePage() as unknown as Page, selector);

  function stubPage(body: unknown, found: Record<string, unknown> = {}) {
    vi.stubGlobal('HTMLElement', FakeHTMLElement);
    vi.stubGlobal('document', {
      body,
      querySelector: (selector: string) => found[selector] ?? null,
    });
  }

  it('gives the rendered text without runs of blank lines and trailing spaces', async () => {
    stubPage(new FakeHTMLElement('  Title  \n\n\n\nOne\t\nTwo  words\n\nEnd\n'));
    expect(await read()).toBe('Title\n\nOne\nTwo  words\n\nEnd');
  });

  it('reads one element, drawings included, or nothing where there is none', async () => {
    stubPage(new FakeHTMLElement('Whole page'), {
      article: new FakeHTMLElement('Article'),
      svg: { textContent: ' Label ' },
      br: { textContent: null },
    });
    expect(await read('article')).toBe('Article');
    expect(await read('svg')).toBe('Label');
    expect(await read('br')).toBe('');
    expect(await read('.missing')).toBe('');
    stubPage(null);
    expect(await read()).toBe('');
  });
});

describe('the accessibility tree', () => {
  const childrenOf = (...lines: string[]) =>
    parseAriaSnapshot(['- document:', ...lines.map((line) => `  ${line}`)].join('\n')).children;

  it('is read from the root of the page, and is null for an empty page', async () => {
    const page = new FakePage();
    expect(await getAccessibilityTree(page as unknown as Page)).toBeNull();
    page.aria = '- document:\n  - button "Go"';
    expect(await getAccessibilityTree(page as unknown as Page)).toEqual({
      role: 'document',
      name: '',
      children: [{ role: 'button', name: 'Go' }],
    });
  });

  it('puts nodes under their parents by indentation', () => {
    expect(
      childrenOf(
        '- navigation "Main":',
        '  - list:',
        '    - listitem "Home"',
        '    - listitem "About"',
        '  - button "Menu"',
        '- heading "Title" [level=1]'
      )
    ).toEqual([
      {
        role: 'navigation',
        name: 'Main',
        children: [
          {
            role: 'list',
            name: '',
            children: [
              { role: 'listitem', name: 'Home' },
              { role: 'listitem', name: 'About' },
            ],
          },
          { role: 'button', name: 'Menu' },
        ],
      },
      { role: 'heading', name: 'Title' },
    ]);
  });

  it.each([
    ['- paragraph: Hello: world', 'paragraph', 'Hello: world'],
    ['- paragraph: "quoted: \\"value\\""', 'paragraph', 'quoted: "value"'],
    ["- paragraph: 'it''s'", 'paragraph', "it's"],
    ['- paragraph: "', 'paragraph', '"'],
    ['- checkbox "Agree" [checked] [disabled]', 'checkbox', 'Agree'],
    ['- link "Say \\"hi\\": now":', 'link', 'Say "hi": now'],
    [`- 'button "Sub: mit"'`, 'button', 'Sub: mit'],
    [`- 'heading "It''s here" [level=2]'`, 'heading', "It's here"],
    [`- 'link "A: b"': text`, 'link', 'A: b'],
    [`- 'link': "text"`, 'link', 'text'],
    ['- navigation:', 'navigation', ''],
    ['- img', 'img', ''],
  ])('reads %s', (line, role, name) => {
    expect(childrenOf(line)).toEqual([{ role, name }]);
  });

  it('skips properties and lines it does not know', () => {
    expect(
      childrenOf('- textbox "Email":', '  - /placeholder: you@site.test', 'plain', '- "???"', '')
    ).toEqual([{ role: 'textbox', name: 'Email' }]);
  });

  it('keeps several roots under one', () => {
    expect(parseAriaSnapshot('- banner\n- main')).toEqual({
      role: 'WebArea',
      name: '',
      children: [
        { role: 'banner', name: '' },
        { role: 'main', name: '' },
      ],
    });
  });
});

describe('elementToInfo', () => {
  type Style = { visibility?: string; display?: string; opacity?: string };

  /** An element in the parents given by their styles, the closest first */
  function handleOf(
    { width = 30, height = 40, text = ' Click me ' as string | null },
    ...styles: Style[]
  ) {
    const [own = {}, ...parents] = styles;
    const wrap = ([style, ...rest]: Style[]): object | null =>
      style ? { style, parentElement: wrap(rest) } : null;
    const element = {
      tagName: 'BUTTON',
      textContent: text,
      attributes: [
        { name: 'id', value: 'go' },
        { name: 'class', value: 'big' },
      ],
      getBoundingClientRect: () => ({ x: 10, y: 20, width, height, top: 20 }),
      ownerDocument: {
        defaultView: { getComputedStyle: (node: { style: Style }) => node.style },
      },
      style: own,
      parentElement: wrap(parents),
    };
    return {
      evaluate: async (fn: (target: unknown) => unknown) => fn(element),
    } as unknown as ElementHandle;
  }

  it('describes an element with where it is on the page', async () => {
    expect(await elementToInfo(handleOf({}, {}, {}))).toEqual({
      tag: 'button',
      text: 'Click me',
      attributes: { id: 'go', class: 'big' },
      boundingBox: { x: 10, y: 20, width: 30, height: 40 },
      visible: true,
    });
  });

  it('gives at most 200 characters of its text', async () => {
    expect((await elementToInfo(handleOf({ text: 'x'.repeat(500) }))).text).toHaveLength(200);
    expect((await elementToInfo(handleOf({ text: null }))).text).toBe('');
  });

  it.each([{ width: 0 }, { height: 0 }])('has no box and is not visible at %j', async (size) => {
    const info = await elementToInfo(handleOf(size));
    expect([info.boundingBox, info.visible]).toEqual([undefined, false]);
  });

  it.each([{ visibility: 'hidden' }, { display: 'none' }, { opacity: '0' }])(
    'is not visible with %j on itself or a parent, but keeps its box',
    async (style) => {
      for (const styles of [[style], [{}, {}, style]]) {
        const info = await elementToInfo(handleOf({}, ...styles));
        expect(info.visible).toBe(false);
        expect(info.boundingBox).toBeDefined();
      }
    }
  );
});
