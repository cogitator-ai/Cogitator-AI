import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createExtractStructuredTool,
  createExtractTableTool,
  createGetHtmlTool,
  createGetLinksTool,
  createGetTextTool,
  createQuerySelectorAllTool,
} from '../tools/extraction';
import { FakePage, toolContext } from './fake-page';

/** As much of a DOM element as the extraction functions read */
class FakeElement {
  innerText: string;

  constructor(
    readonly tagName: string,
    readonly textContent: string | null,
    readonly attributes: Record<string, string> = {},
    private readonly box = { width: 10, height: 10 },
    readonly checkVisibility?: () => boolean
  ) {
    this.innerText = `rendered ${textContent}`;
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  getBoundingClientRect() {
    return this.box;
  }
}

class FakeTable {
  readonly rows: Array<{ cells: FakeElement[] }>;
  readonly tHead: { rows: Array<{ cells: FakeElement[] }> } | null;

  constructor(rows: string[][], headRows = 0) {
    this.rows = rows.map((cells) => ({ cells: cells.map((text) => new FakeElement('TD', text)) }));
    this.tHead = headRows > 0 ? { rows: this.rows.slice(0, headRows) } : null;
  }
}

/** Puts a document in place where each selector finds the elements given for it */
function stubDocument(found: Record<string, unknown[]>, body: unknown = null) {
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('HTMLTableElement', FakeTable);
  vi.stubGlobal('document', {
    body,
    querySelector: (selector: string) => found[selector]?.[0] ?? null,
    querySelectorAll: (selector: string) => found[selector] ?? [],
  });
}

describe('extraction tools', () => {
  const page = new FakePage();
  const session = page.session();

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('browser_get_text reads what is rendered on the page, or the first element', async () => {
    stubDocument({}, new FakeElement('BODY', 'page'));
    const tool = createGetTextTool(session);
    expect(await tool.execute({}, toolContext)).toEqual({ text: 'rendered page' });
    expect(await tool.execute({ selector: 'svg' }, toolContext)).toEqual({
      text: 'text of svg[0]',
    });
    stubDocument({});
    expect(await tool.execute({}, toolContext)).toEqual({ text: '' });
  });

  it('browser_get_html reads the page, or an element with or without its own tag', async () => {
    const tool = createGetHtmlTool(session);
    expect([
      await tool.execute({}, toolContext),
      await tool.execute({ selector: 'p' }, toolContext),
      await tool.execute({ selector: 'p', outer: true }, toolContext),
    ]).toEqual([{ html: '<html>page</html>' }, { html: 'inner of p' }, { html: 'outer of p' }]);
  });

  describe('browser_get_links', () => {
    const anchors = [
      new FakeElement('A', ' Docs ', { href: '/docs', title: 'Read' }),
      new FakeElement('A', null, { href: 'https://[broken' }),
      new FakeElement('A', 'No link'),
    ];

    it('gives the links as written, or resolved against a base', async () => {
      stubDocument({ a: anchors });
      const tool = createGetLinksTool(session);
      expect(await tool.execute({}, toolContext)).toEqual({
        links: [
          { text: 'Docs', href: '/docs', title: 'Read' },
          { text: '', href: 'https://[broken', title: undefined },
          { text: 'No link', href: '', title: undefined },
        ],
      });
      const resolved = await tool.execute({ baseUrl: 'https://site.test/a/' }, toolContext);
      expect(resolved.links.map((link) => link.href)).toEqual([
        'https://site.test/docs',
        'https://[broken',
        '',
      ]);
    });

    it('looks only inside the element of the selector', async () => {
      stubDocument({ a: anchors, nav: [{ querySelectorAll: () => anchors.slice(2) }] });
      const tool = createGetLinksTool(session);
      expect((await tool.execute({ selector: 'nav' }, toolContext)).links).toHaveLength(1);
      expect((await tool.execute({ selector: 'aside' }, toolContext)).links).toEqual([]);
    });
  });

  describe('browser_query_selector_all', () => {
    const tool = createQuerySelectorAllTool(session);

    it('gives at most `limit` elements, and 200 characters of text of each', async () => {
      stubDocument({ p: Array.from({ length: 3 }, () => new FakeElement('P', 'x'.repeat(300))) });
      const all = await tool.execute({ selector: 'p' }, toolContext);
      expect(all.elements.map((element) => element.text.length)).toEqual([200, 200, 200]);
      for (const [limit, count] of [
        [2, 2],
        [0, 0],
        [9, 3],
      ]) {
        const { elements } = await tool.execute({ selector: 'p', limit }, toolContext);
        expect(elements).toHaveLength(count!);
      }
    });

    it('gives the usual attributes, or the ones asked for', async () => {
      const attributes = { id: 'i', class: '', href: '/h', 'data-x': '1' };
      stubDocument({ a: [new FakeElement('A', ' Go ', attributes)] });
      const { elements } = await tool.execute({ selector: 'a' }, toolContext);
      expect(elements).toEqual([
        { tag: 'a', text: 'Go', attributes: { id: 'i', class: '', href: '/h' }, visible: true },
      ]);
      const asked = await tool.execute(
        { selector: 'a', attributes: ['data-x', 'missing'] },
        toolContext
      );
      expect(asked.elements[0]!.attributes).toEqual({ 'data-x': '1' });
    });

    it.each([
      [true, { width: 1, height: 1 }, undefined],
      [true, { width: 1, height: 1 }, () => true],
      [false, { width: 1, height: 1 }, () => false],
      [false, { width: 0, height: 1 }, () => true],
      [false, { width: 1, height: 0 }, () => true],
    ])('says visible: %s for a box of %j', async (visible, box, checkVisibility) => {
      stubDocument({ p: [new FakeElement('P', '', {}, box, checkVisibility)] });
      const { elements } = await tool.execute({ selector: 'p' }, toolContext);
      expect(elements[0]!.visible).toBe(visible);
    });
  });

  describe('browser_extract_table', () => {
    const rows = [
      ['Group', ''],
      [' Name ', 'Age'],
      ['Ann', '30'],
    ];

    it.each([
      ['the last row of the head', 2, { headers: ['Name', 'Age'], rows: [['Ann', '30']] }],
      [
        'the first row without a head',
        0,
        {
          headers: ['Group', ''],
          rows: [
            ['Name', 'Age'],
            ['Ann', '30'],
          ],
        },
      ],
    ])('takes the headers from %s', async (_title, headRows, expected) => {
      stubDocument({ table: [new FakeTable(rows, headRows)] });
      expect(await createExtractTableTool(session).execute({}, toolContext)).toEqual(expected);
    });

    it('finds the table in the element of the selector, or nothing', async () => {
      const table = new FakeTable([['A'], ['1']]);
      stubDocument({
        table: [new FakeTable([['Other']])],
        '#wrap': [{ querySelector: () => table }],
        '#empty': [{ querySelector: () => null }],
        '#rows': [new FakeTable([])],
      });
      const tool = createExtractTableTool(session);
      const read = (selector: string) => tool.execute({ selector }, toolContext);
      expect(await read('#wrap')).toEqual({ headers: ['A'], rows: [['1']] });
      for (const selector of ['#empty', '#rows', '#missing']) {
        expect(await read(selector)).toEqual({ headers: [], rows: [] });
      }
    });
  });

  it('browser_extract_structured gives the readable text with where it is from', async () => {
    stubDocument({ main: [new FakeElement('MAIN', 'x')] });
    const input = { instruction: 'the prices', selector: 'main' };
    expect(await createExtractStructuredTool(session).execute(input, toolContext)).toEqual({
      instruction: 'the prices',
      text: 'rendered x',
      url: 'https://site.test/now',
      title: 'Now',
    });
  });
});
