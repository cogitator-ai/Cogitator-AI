import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createClickTool,
  createDragAndDropTool,
  createFillFormTool,
  createHoverTool,
  createPressKeyTool,
  createScrollTool,
  createSelectOptionTool,
  createTypeTool,
  createUploadFileTool,
} from '../tools/interaction';
import { FakePage, toolContext } from './fake-page';

describe('interaction tools', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('browser_click and browser_hover act on the selector with the options given', async () => {
    const page = new FakePage();
    const position = { x: 1, y: 2 };
    await createClickTool(page.session()).execute(
      { selector: '#a', button: 'right', clickCount: 2, position },
      toolContext
    );
    await createHoverTool(page.session()).execute({ selector: '#b', position }, toolContext);
    expect(page.calls).toEqual([
      ['click', '#a', { button: 'right', clickCount: 2, position }],
      ['hover', '#b', { position }],
    ]);
  });

  it.each([
    ['fills at once', {}, [['fill', '#q', 'cats']]],
    [
      'types with a delay, after the text there is',
      { delay: 20 },
      [['type', '#q', 'cats', { delay: 20 }]],
    ],
    [
      'types with a delay into an emptied field',
      { delay: 20, clearFirst: true },
      [
        ['fill', '#q', ''],
        ['type', '#q', 'cats', { delay: 20 }],
      ],
    ],
  ])('browser_type %s', async (_title, options, calls) => {
    const page = new FakePage();
    await createTypeTool(page.session()).execute(
      { selector: '#q', text: 'cats', ...options },
      toolContext
    );
    expect(page.calls).toEqual(calls);
  });

  it('browser_select_option passes only the ways to choose that were given', async () => {
    const page = new FakePage();
    const tool = createSelectOptionTool(page.session());
    expect(await tool.execute({ selector: 's', value: '' }, toolContext)).toEqual({
      selected: ['selected'],
    });
    await tool.execute({ selector: 's', label: 'Two', index: 0 }, toolContext);
    expect(page.calls).toEqual([
      ['selectOption', 's', { value: '' }],
      ['selectOption', 's', { label: 'Two', index: 0 }],
    ]);
  });

  it.each([
    ['up', undefined, 0, -500],
    ['down', 120, 0, 120],
    ['left', 0, -0, 0],
    ['left', 80, -80, 0],
    ['right', undefined, 500, 0],
  ] as const)('browser_scroll %s by %s', async (direction, amount, x, y) => {
    const page = new FakePage();
    const scrolled: number[][] = [];
    vi.stubGlobal('window', { scrollBy: (...delta: number[]) => scrolled.push(delta) });
    const tool = createScrollTool(page.session());
    await tool.execute({ direction, amount }, toolContext);
    expect(scrolled).toEqual([[x, y]]);
    await tool.execute({ direction, amount, selector: '#list' }, toolContext);
    expect(page.calls).toEqual([['scrollBy', '#list', x, y]]);
    expect(scrolled).toHaveLength(1);
  });

  it('browser_press_key holds the modifiers', async () => {
    const page = new FakePage();
    const tool = createPressKeyTool(page.session());
    await tool.execute({ key: 'Enter' }, toolContext);
    await tool.execute({ key: 'a', modifiers: ['Control', 'Shift'] }, toolContext);
    expect(page.calls).toEqual([
      ['press', 'Enter'],
      ['press', 'Control+Shift+a'],
    ]);
  });

  it('tells the model what was done, and fails when it was not', async () => {
    const page = new FakePage();
    const session = page.session();
    const selector = '#a';
    const click = createClickTool(session);
    expect([
      await click.execute({ selector }, toolContext),
      await createTypeTool(session).execute({ selector, text: 'x' }, toolContext),
      await createHoverTool(session).execute({ selector }, toolContext),
      await createScrollTool(session).execute({ selector, direction: 'up' }, toolContext),
      await createPressKeyTool(session).execute({ key: 'Tab' }, toolContext),
      await createDragAndDropTool(session).execute(
        { source: '#card', target: '#done' },
        toolContext
      ),
    ]).toEqual([
      { clicked: true },
      { typed: true },
      { hovered: true },
      { scrolled: true },
      { pressed: true },
      { dropped: true },
    ]);
    expect(page.calls.at(-1)).toEqual(['dragAndDrop', '#card', '#done']);
    page.failures.click = new Error('Timeout 10000ms exceeded');
    await expect(click.execute({ selector }, toolContext)).rejects.toThrow('Timeout 10000ms');
  });

  describe('browser_fill_form', () => {
    it.each([
      'input[name="Email"]',
      'input[placeholder="Email"]',
      'input[aria-label="Email"]',
      'textarea[name="Email"]',
      'select[name="Email"]',
      'label:email *',
      'label:Your Email address',
    ])('finds a field by %s', async (selector) => {
      const page = new FakePage({ [selector]: 2 });
      const tool = createFillFormTool(page.session());
      expect(await tool.execute({ fields: { Email: 'a@b.c' } }, toolContext)).toEqual({
        filled: ['Email'],
        skipped: [],
        errors: [],
      });
      expect(page.calls).toEqual([['fill', `${selector}[0]`, 'a@b.c']]);
    });

    it('fills, checks and selects by the type of the value, each field once', async () => {
      const page = new FakePage({
        'input[name="name"]': 1,
        'input[placeholder="name"]': 1,
        'input[name="agree"]': 1,
        'input[name="spam"]': 1,
        'select[name="tags"]': 1,
      });
      await createFillFormTool(page.session()).execute(
        { fields: { name: '', agree: true, spam: false, tags: ['a', 'b'] } },
        toolContext
      );
      expect(page.calls).toEqual([
        ['fill', 'input[name="name"][0]', ''],
        ['check', 'input[name="agree"][0]'],
        ['uncheck', 'input[name="spam"][0]'],
        ['selectOption', 'select[name="tags"][0]', ['a', 'b']],
      ]);
    });

    it('goes on after a field it cannot find or fill, and tells which', async () => {
      const page = new FakePage({ 'input[name="agree"]': 1, 'input[name="name"]': 1 });
      page.failures.check = new Error('Not a checkbox or radio button');
      const result = await createFillFormTool(page.session()).execute(
        { fields: { missing: 'x', agree: true, name: 'Ann' } },
        toolContext
      );
      expect(result).toEqual({
        filled: ['name'],
        skipped: ['missing', 'agree'],
        errors: [{ field: 'agree', error: 'Not a checkbox or radio button' }],
      });
    });

    it('prefers the whole label and never takes a part of a word for a label', async () => {
      const page = new FakePage({ 'label:Username': 1, 'label:Name of pet': 1, 'label:Name:': 1 });
      const tool = createFillFormTool(page.session());
      await tool.execute({ fields: { Name: 'Ann' } }, toolContext);
      expect(page.calls).toEqual([['fill', 'label:Name:[0]', 'Ann']]);

      const other = new FakePage({ 'label:Username': 1 });
      const result = await createFillFormTool(other.session()).execute(
        { fields: { Name: 'Ann' } },
        toolContext
      );
      expect(result.skipped).toEqual(['Name']);
    });

    it('keeps a field name inside its selector', async () => {
      const page = new FakePage({ 'input[name="a\\"], [b=\\\\"]': 1 });
      const result = await createFillFormTool(page.session()).execute(
        { fields: { 'a"], [b=\\': 'x' } },
        toolContext
      );
      expect(result.filled).toHaveLength(1);
    });
  });

  it('browser_upload_file takes files that are there, by absolute path', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'cogitator-upload-'));
    try {
      const file = join(folder, 'report.txt');
      await writeFile(file, 'x');
      const page = new FakePage();
      const tool = createUploadFileTool(page.session());
      await tool.execute(
        { selector: '#f', filePaths: [relative(process.cwd(), file)] },
        toolContext
      );
      expect(page.calls).toEqual([['setInputFiles', '#f', [file]]]);

      const missing = join(folder, 'missing.txt');
      await expect(
        tool.execute({ selector: '#f', filePaths: [file, missing] }, toolContext)
      ).rejects.toThrow(`Upload file not found: ${missing}`);
      expect(page.calls).toHaveLength(1);
    } finally {
      await rm(folder, { recursive: true });
    }
  });
});
