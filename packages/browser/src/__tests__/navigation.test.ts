import { describe, expect, it } from 'vitest';
import {
  createGoBackTool,
  createGoForwardTool,
  createNavigateTool,
  createReloadTool,
  createWaitForNavigationTool,
  createWaitForSelectorTool,
} from '../tools/navigation';
import { FakePage, toolContext } from './fake-page';

const here = { url: 'https://site.test/now', title: 'Now' };

describe('navigation tools', () => {
  it('browser_navigate waits for the load by default and tells where it ended up', async () => {
    const page = new FakePage();
    const navigate = createNavigateTool(page.session());
    const url = 'https://site.test/';
    expect(await navigate.execute({ url }, toolContext)).toEqual({ ...here, status: 200 });
    await navigate.execute({ url, waitUntil: 'commit' }, toolContext);
    expect(page.calls).toEqual([
      ['goto', url, { waitUntil: 'load' }],
      ['goto', url, { waitUntil: 'commit' }],
    ]);
    page.response = null;
    expect(await navigate.execute({ url: 'about:blank' }, toolContext)).toMatchObject({
      status: 0,
    });
  });

  it('browser_navigate does not visit what robots.txt disallows', async () => {
    const page = new FakePage();
    await expect(
      createNavigateTool(page.session()).execute({ url: 'https://disallowed.test/' }, toolContext)
    ).rejects.toThrow('robots.txt does not allow');
    expect(page.calls).toEqual([]);
  });

  it.each([
    ['browser_go_back', createGoBackTool],
    ['browser_go_forward', createGoForwardTool],
  ])('%s tells whether there was a page to go to', async (_name, create) => {
    const page = new FakePage();
    const tool = create(page.session());
    expect(await tool.execute({}, toolContext)).toEqual({ ...here, navigated: true });
    page.response = null;
    expect(await tool.execute({}, toolContext)).toEqual({ ...here, navigated: false });
  });

  it('browser_reload and browser_wait_for_navigation have defaults', async () => {
    const page = new FakePage();
    const reload = createReloadTool(page.session());
    expect(await reload.execute({}, toolContext)).toEqual(here);
    await reload.execute({ waitUntil: 'networkidle' }, toolContext);
    const wait = createWaitForNavigationTool(page.session());
    expect(await wait.execute({}, toolContext)).toEqual(here);
    await wait.execute({ url: '**/done', timeout: 50 }, toolContext);
    expect(page.calls).toEqual([
      ['reload', { waitUntil: 'load' }],
      ['reload', { waitUntil: 'networkidle' }],
      ['waitForURL', '**', { timeout: undefined }],
      ['waitForURL', '**/done', { timeout: 50 }],
    ]);
  });

  it('browser_wait_for_selector answers a timeout, and fails with any other error', async () => {
    const page = new FakePage();
    const tool = createWaitForSelectorTool(page.session());
    const input = { selector: '#x', state: 'hidden', timeout: 50 } as const;
    expect(await tool.execute(input, toolContext)).toEqual({ found: true });
    expect(page.calls).toEqual([['waitForSelector', '#x', { state: 'hidden', timeout: 50 }]]);

    page.failures.waitForSelector = Object.assign(new Error('late'), { name: 'TimeoutError' });
    expect(await tool.execute(input, toolContext)).toEqual({ found: false });
    page.failures.waitForSelector = new Error('Unexpected token "!"');
    await expect(tool.execute(input, toolContext)).rejects.toThrow('Unexpected token');
  });
});
