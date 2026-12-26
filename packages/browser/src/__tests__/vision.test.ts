import { describe, expect, it } from 'vitest';
import {
  createClickByDescriptionTool,
  createFindByDescriptionTool,
  createScreenshotElementTool,
  createScreenshotTool,
} from '../tools/vision';
import { FakePage, toolContext } from './fake-page';

describe('browser_screenshot', () => {
  it.each([
    [{}, [{ type: 'png' }]],
    [{ fullPage: true }, [{ type: 'png', fullPage: true }]],
    [{ quality: 0 }, [{ type: 'jpeg', quality: 0 }]],
    [{ selector: '#hero' }, ['#hero[0]', { type: 'png' }]],
    [
      { selector: '#hero', fullPage: true, quality: 50 },
      ['#hero[0]', { type: 'jpeg', quality: 50 }],
    ],
  ])('for %j takes the picture asked for', async (input, details) => {
    const page = new FakePage();
    const result = await createScreenshotTool(page.session()).execute(input, toolContext);
    expect(page.calls).toEqual([['screenshot', ...details]]);
    expect(result.image).toBe(Buffer.from('image').toString('base64'));
    expect(result.mimeType).toBe('quality' in input ? 'image/jpeg' : 'image/png');
  });

  const png = (width: number, height: number) => {
    const image = Buffer.alloc(24);
    image.writeUInt32BE(0x89504e47, 0);
    image.writeUInt32BE(width, 16);
    image.writeUInt32BE(height, 20);
    return image;
  };
  /** A JPEG with the segments given before its frame, whose marker differs by encoding */
  const jpeg = (width: number, height: number, frame: number, ...before: number[][]) =>
    Buffer.from([
      0xff,
      0xd8,
      ...before.flat(),
      0xff,
      frame,
      0x00,
      0x11,
      0x08,
      height >> 8,
      height & 0xff,
      width >> 8,
      width & 0xff,
      0x03,
      0x01,
    ]);
  /** Looks like a frame of 257x257 to a reader that does not skip the segment it is in */
  const thumbnail = [
    0xff, 0xe0, 0x00, 0x0d, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x01, 0x01, 0x01, 0, 0,
  ];

  it.each([
    ['a PNG', png(2560, 1440), 2560, 1440],
    ['a baseline JPEG', jpeg(2560, 1440, 0xc0), 2560, 1440],
    ['a progressive JPEG with a thumbnail', jpeg(300, 5000, 0xc2, thumbnail), 300, 5000],
    ['a JPEG with a table before the frame', jpeg(300, 200, 0xc1, [0xff, 0xc4, 0, 3, 9]), 300, 200],
    [
      'a JPEG with fill bytes and a marker alone',
      jpeg(300, 200, 0xc0, [0xff, 0xff, 0x01]),
      300,
      200,
    ],
    ['a cut PNG', png(5, 5).subarray(0, 23), 1280, 720],
    ['a cut JPEG', jpeg(5, 5, 0xc0).subarray(0, 9), 1280, 720],
  ])('tells the size in pixels of %s', async (_name, image, width, height) => {
    const page = new FakePage();
    page.image = image;
    const tool = createScreenshotTool(page.session());
    expect(await tool.execute({}, toolContext)).toMatchObject({ width, height });
  });

  it('takes the size of the element where the picture does not tell it', async () => {
    const page = new FakePage();
    const tool = createScreenshotTool(page.session());
    page.box = { x: 1, y: 2, width: 99.6, height: 50.2 };
    expect(await tool.execute({ selector: 'a' }, toolContext)).toMatchObject({
      width: 100,
      height: 50,
    });
    page.box = null;
    expect(await tool.execute({ selector: 'a' }, toolContext)).toMatchObject({
      width: 0,
      height: 0,
    });
  });

  it('of an element comes with its place on the page', async () => {
    const page = new FakePage();
    const tool = createScreenshotElementTool(page.session());
    page.box = { x: 1, y: 2, width: 30, height: 40 };
    expect(await tool.execute({ selector: '.card' }, toolContext)).toEqual({
      image: Buffer.from('image').toString('base64'),
      boundingBox: { x: 1, y: 2, width: 30, height: 40 },
    });
    expect(page.calls).toEqual([['screenshot', '.card[0]', { type: 'png' }]]);
    page.box = null;
    expect(await tool.execute({ selector: '.card' }, toolContext)).toMatchObject({
      boundingBox: null,
    });
  });
});

describe('browser_find_by_description', () => {
  async function find(description: string, ...lines: string[]) {
    const page = new FakePage();
    page.aria = lines.map((line) => `- ${line}`).join('\n');
    return createFindByDescriptionTool(page.session()).execute({ description }, toolContext);
  }

  const lines = [
    'button "Submit"',
    'button "X"',
    'link "OK"',
    'link "Home (new)"',
    `'button "Checkout: 2 items"'`,
    'paragraph: Shipping is free over $50',
    'button "Отправить"',
    'button "提交订单"',
  ];

  it.each([
    ['submit', ['Submit']],
    ['SHIPPING IS', ['Shipping is free over $50']],
    ['the submit button', ['Submit']],
    ['resubmit it', []],
    ['go to home (new)', ['Home (new)']],
    ['кнопка отправить, пожалуйста', ['Отправить']],
    ['переотправить', []],
    ['请点击提交订单按钮', ['提交订单']],
    ['link', ['OK', 'Home (new)']],
    ['li', []],
    ['the ok one', []],
    ['x', []],
    ['nothing like it', []],
  ])('for %j finds %j', async (description, names) => {
    const { elements, total } = await find(description, ...lines);
    expect(elements.map((element) => element.name)).toEqual(names);
    expect(total).toBe(names.length);
  });

  it('describes what it found, inside other nodes too', async () => {
    expect(await find('home', 'navigation:\n  - list:\n    - link "Home"')).toEqual({
      elements: [{ role: 'link', name: 'Home', description: 'link: "Home"' }],
      total: 1,
    });
  });

  it('gives at most 50 elements and tells how many there are', async () => {
    const { elements, total } = await find('row', ...Array.from({ length: 60 }, () => 'row "Row"'));
    expect([elements.length, total]).toEqual([50, 60]);
  });

  it('finds nothing on an empty page', async () => {
    expect(await find('anything')).toEqual({ elements: [], total: 0 });
  });
});

describe('browser_click_by_description', () => {
  const ways = ['button:Save', 'link:Save', 'text:Save', 'label:Save', 'placeholder:Save'];

  it.each(ways.map((way, i) => [way, ways.slice(i)] as const))(
    'clicks %s before the ways after it',
    async (way, present) => {
      const page = new FakePage(Object.fromEntries(present.map((selector) => [selector, 1])));
      const tool = createClickByDescriptionTool(page.session());
      expect(await tool.execute({ description: 'Save' }, toolContext)).toEqual({
        clicked: true,
        element: { description: 'Save', index: 0 },
      });
      expect(page.calls).toEqual([['click', `${way}[0]`]]);
    }
  );

  it('clicks the match of the index, and nothing when there are fewer', async () => {
    const page = new FakePage({ 'button:Save': 2, 'link:Save': 9 });
    const tool = createClickByDescriptionTool(page.session());
    expect(await tool.execute({ description: 'Save', index: 1 }, toolContext)).toMatchObject({
      clicked: true,
      element: { index: 1 },
    });
    for (const input of [{ description: 'Save', index: 2 }, { description: 'Other' }]) {
      expect(await tool.execute(input, toolContext)).toEqual({ clicked: false, element: null });
    }
    expect(page.calls).toEqual([['click', 'button:Save[1]']]);
  });
});
