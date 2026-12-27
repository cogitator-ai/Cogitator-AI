import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import path from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import {
  BrowserSession,
  browserTools,
  findFormField,
  getAccessibilityTree,
  getReadableText,
  smartSelect,
  type AccessibilityNode,
} from '@cogitator-ai/browser';
import { Agent, Cogitator } from '@cogitator-ai/core';
import type { ToolContext } from '@cogitator-ai/types';
import { startFakeOllama } from '../../helpers/fake-ollama';

const HOME = `<!DOCTYPE html>
<html>
<head><title>Home</title><style>.internal { color: red; }</style></head>
<body>
  <h1 id="heading">Hello Browser</h1>
  <button id="toggle" onclick="this.textContent = 'Clicked!'">Click me</button>
  <form onsubmit="event.preventDefault(); document.getElementById('form-result').textContent = 'Submitted: ' + new FormData(this).get('username')">
    <input name="username" placeholder="Username" />
    <label for="mail">Email</label><input id="mail" name="email" type="email" />
    <button type="submit" id="submit">Submit</button>
  </form>
  <div id="form-result"></div>
  <nav id="links">
    <a href="/page-one">Page One</a>
    <a id="next" href="/page-two" title="Second page">Page Two</a>
    <a href="https://example.com">External</a>
  </nav>
  <table id="people">
    <thead><tr><th>Name</th><th>City</th></tr></thead>
    <tbody><tr><td>Alice</td><td>NYC</td></tr><tr><td>Bob</td><td>LA</td></tr></tbody>
  </table>
  <img id="picture" src="/picture.png" alt="pixel" data-custom="custom value" />
  <select id="fruit"><option value="apple">Apple</option><option value="banana">Banana</option></select>
  <div id="hover" onmouseenter="document.getElementById('hover-result').textContent='hovered'">Hover me</div>
  <div id="hover-result"></div>
  <div id="scroller" style="height:200px;overflow-y:scroll"><div style="height:1000px">Tall</div></div>
  <input id="keys" onkeydown="if (event.key === 'Enter') document.getElementById('key-result').textContent = 'entered'" />
  <div id="key-result"></div>
  <div id="source" draggable="true" ondragstart="event.dataTransfer.setData('text', 'cargo')">Drag me</div>
  <div id="target" ondrop="event.preventDefault(); this.textContent = event.dataTransfer.getData('text')" ondragover="event.preventDefault()">Drop here</div>
  <input type="file" id="file" />
  <div style="height:2000px"></div>
  <script>var internalVar = 42;</script>
</body>
</html>`;

const PAGE_TWO =
  '<!DOCTYPE html><html><head><title>Page Two</title></head><body><h1>Two</h1></body></html>';

const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

const ctx: ToolContext = {
  agentId: 'e2e-test',
  runId: 'e2e-run',
  signal: AbortSignal.timeout(120_000),
};

describe.skipIf(!process.env.TEST_BROWSER)('Browser: tools on a real page', () => {
  let server: http.Server;
  let requests: Array<{ url: string; headers: http.IncomingHttpHeaders }>;
  let folder: string;
  let baseUrl: string;
  let session: BrowserSession;

  const call = async <T = Record<string, unknown>>(name: string, args: unknown = {}) => {
    const found = browserTools(session).find((entry) => entry.name === `browser_${name}`);
    if (!found) throw new Error(`No tool ${name}`);
    return (await found.execute(args, ctx)) as T;
  };
  const textOf = (selector: string) => session.page.locator(selector).textContent();
  const fetchInPage = (url: string) =>
    session.page.evaluate(
      (target) =>
        fetch(target).then(
          async (response) => {
            await response.text();
            return response.status;
          },
          () => 'failed'
        ),
      url
    );

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      requests.push({ url, headers: req.headers });
      if (url === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: first\n\n');
        return;
      }
      const [type, body] = url.startsWith('/api/')
        ? ['application/json', '{"status":"ok"}']
        : url.endsWith('.png')
          ? ['image/png', PIXEL]
          : ['text/html', url === '/page-two' ? PAGE_TWO : HOME];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(body);
    });
    requests = [];
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    folder = mkdtempSync(path.join(tmpdir(), 'browser-e2e-'));
    mkdirSync(path.join(folder, 'uploads'));
    writeFileSync(path.join(folder, 'uploads', 'report.txt'), 'hello upload');
    writeFileSync(path.join(folder, 'private-key'), 'secret');

    session = new BrowserSession({ uploadDirs: [path.join(folder, 'uploads')] });
    await session.start();
  });

  afterAll(async () => {
    await session?.close();
    rmSync(folder, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    await session.page.goto(baseUrl);
    requests = [];
  });

  it('navigate, go through the history and follow a link', async () => {
    expect(await call('navigate', { url: `${baseUrl}/page-two` })).toMatchObject({
      url: `${baseUrl}/page-two`,
      title: 'Page Two',
      status: 200,
    });
    expect(await call('go_back')).toMatchObject({ url: `${baseUrl}/`, title: 'Home' });
    expect(await call('go_forward')).toMatchObject({ title: 'Page Two' });
    expect(await call('reload')).toMatchObject({ title: 'Page Two' });
    await call('go_back');
    expect(await call('get_current_url')).toMatchObject({ url: `${baseUrl}/`, title: 'Home' });

    const arrived = call('wait_for_navigation', { url: '**/page-two', timeout: 10_000 });
    await call('click', { selector: '#next' });
    expect(await arrived).toMatchObject({ url: `${baseUrl}/page-two`, title: 'Page Two' });

    await expect(call('navigate', { url: 'not-a-valid-url' })).rejects.toThrow(/invalid url/i);
  });

  it('act on the elements of the page', async () => {
    await call('click', { selector: '#toggle' });
    expect(await textOf('#toggle')).toBe('Clicked!');

    await call('type', { selector: '[name=username]', text: 'first', clearFirst: true });
    await call('type', { selector: '[name=username]', text: 'second', clearFirst: true });
    expect(await session.page.inputValue('[name=username]')).toBe('second');

    expect(await call('select_option', { selector: '#fruit', value: 'banana' })).toMatchObject({
      selected: ['banana'],
    });
    expect(await session.page.inputValue('#fruit')).toBe('banana');

    await call('hover', { selector: '#hover' });
    expect(await textOf('#hover-result')).toBe('hovered');

    await call('scroll', { direction: 'down', amount: 200, selector: '#scroller' });
    await expect
      .poll(() => session.page.locator('#scroller').evaluate((element) => element.scrollTop), {
        timeout: 5_000,
      })
      .toBe(200);

    await session.page.click('#keys');
    await call('press_key', { key: 'Enter' });
    expect(await textOf('#key-result')).toBe('entered');

    await call('drag_and_drop', { source: '#source', target: '#target' });
    expect(await textOf('#target')).toBe('cargo');
  });

  it('fill fields by their labels, whole words only', async () => {
    await session.page.setContent(`
      <div aria-label="Name section">about you</div>
      <label>Username <input id="user"></label>
      <label for="name">Name *</label><input id="name">
      <label for="mail">Email address</label><input id="mail">
      <label><span>Город</span><input id="city"></label>
      <label>Country <select id="country"><option value="de">Germany</option>
        <option value="fr">France</option></select></label>
      <label><input type="checkbox" id="terms"> I agree to the terms</label>`);

    const result = await call('fill_form', {
      fields: {
        Name: 'Ann',
        Email: 'ann@example.com',
        город: 'Berlin',
        Country: ['fr'],
        'I agree': true,
        User: 'nobody',
      },
    });

    expect(result).toMatchObject({ skipped: ['User'], errors: [] });
    const { page } = session;
    expect(await page.inputValue('#user')).toBe('');
    expect(await page.inputValue('#name')).toBe('Ann');
    expect(await page.inputValue('#mail')).toBe('ann@example.com');
    expect(await page.inputValue('#city')).toBe('Berlin');
    expect(await page.inputValue('#country')).toBe('fr');
    expect(await page.isChecked('#terms')).toBe(true);
  });

  it('upload a file of an allowed folder and no other', async () => {
    const upload = (file: string) =>
      call('upload_file', { selector: '#file', filePaths: [path.join(folder, file)] });
    const chosen = () =>
      session.page
        .locator('#file')
        .evaluate((element: HTMLInputElement) =>
          Array.from(element.files ?? [], (file) => file.name)
        );

    await expect(upload('private-key')).rejects.toThrow('uploadDirs');
    expect(await chosen()).toEqual([]);

    expect(await upload('uploads/report.txt')).toEqual({ uploaded: true });
    expect(await chosen()).toEqual(['report.txt']);
  });

  it('read the page as text, links, tables, elements and markup', async () => {
    expect(await call('get_text', { selector: '#heading' })).toMatchObject({
      text: 'Hello Browser',
    });
    expect(await call('get_html', { selector: '#heading', outer: true })).toMatchObject({
      html: '<h1 id="heading">Hello Browser</h1>',
    });
    expect(
      await call('get_attribute', { selector: '#picture', attribute: 'data-custom' })
    ).toMatchObject({ value: 'custom value' });
    expect(await call('get_links', { selector: '#links', baseUrl })).toMatchObject({
      links: [
        { text: 'Page One', href: `${baseUrl}/page-one` },
        { text: 'Page Two', href: `${baseUrl}/page-two`, title: 'Second page' },
        { text: 'External', href: 'https://example.com/' },
      ],
    });
    expect(await call('extract_table', { selector: '#people' })).toMatchObject({
      headers: ['Name', 'City'],
      rows: [
        ['Alice', 'NYC'],
        ['Bob', 'LA'],
      ],
    });
    const { elements } = await call<{ elements: Array<{ tag: string; text: string }> }>(
      'query_selector_all',
      { selector: '#people tbody td', limit: 3 }
    );
    expect(elements.map(({ tag, text }) => [tag, text])).toEqual([
      ['td', 'Alice'],
      ['td', 'NYC'],
      ['td', 'Bob'],
    ]);
    expect(
      await call('extract_structured', { instruction: 'Get the heading', selector: '#heading' })
    ).toMatchObject({ text: 'Hello Browser', url: `${baseUrl}/`, title: 'Home' });

    const text = await getReadableText(session.page);
    expect(text).toContain('Hello Browser');
    expect(text).not.toMatch(/internal/);
  });

  it('take pictures of the viewport, the whole page and an element', async () => {
    const picture = async (name: string, args: unknown = {}) => {
      const result = await call<{ image: string }>(name, args);
      return { ...result, bytes: Buffer.from(result.image, 'base64') };
    };
    const pngSize = (bytes: Buffer) => {
      expect(bytes.subarray(1, 4).toString()).toBe('PNG');
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    };

    const viewport = await picture('screenshot');
    expect(viewport).toMatchObject({ width: 1280, height: 720 });
    expect(pngSize(viewport.bytes)).toEqual({ width: 1280, height: 720 });
    const whole = await picture('screenshot', { fullPage: true });
    expect(pngSize(whole.bytes).height).toBeGreaterThan(2000);
    const jpeg = await picture('screenshot', { quality: 80 });
    expect(jpeg.bytes.subarray(0, 2).toString('hex')).toBe('ffd8');

    const box = (await session.page.locator('#heading').boundingBox())!;
    const element = await picture('screenshot_element', { selector: '#heading' });
    expect(element).toMatchObject({ boundingBox: box });
    expect(Math.abs(pngSize(element.bytes).height - box.height)).toBeLessThanOrEqual(2);
  });

  it('find elements by what they are called', async () => {
    const rolesOf = (node: AccessibilityNode): string[] => [
      node.role,
      ...(node.children ?? []).flatMap(rolesOf),
    ];
    expect(rolesOf((await getAccessibilityTree(session.page))!)).toEqual(
      expect.arrayContaining(['heading', 'link', 'button', 'textbox'])
    );

    const heading = await smartSelect(session.page, '#heading');
    expect(await heading!.textContent()).toBe('Hello Browser');
    const submit = await smartSelect(session.page, 'Submit');
    expect(await submit!.getAttribute('id')).toBe('submit');
    const username = await findFormField(session.page, 'Username');
    expect(await username!.getAttribute('name')).toBe('username');
    const email = await findFormField(session.page, 'Email');
    expect(await email!.getAttribute('id')).toBe('mail');

    expect(await call('click_by_description', { description: 'Click me' })).toMatchObject({
      clicked: true,
    });
    expect(await textOf('#toggle')).toBe('Clicked!');
  });

  it('see, change and stop the requests of the page', async () => {
    const answered = call('wait_for_response', { urlPattern: '/api/data', timeout: 10_000 });
    await fetchInPage('/api/data');
    expect(await answered).toMatchObject({
      url: `${baseUrl}/api/data`,
      status: 200,
      body: '{"status":"ok"}',
    });

    await call('intercept_request', {
      urlPattern: '**/api/tagged',
      action: 'modify',
      modify: { headers: { 'X-Custom-Header': 'e2e' } },
    });
    expect(await fetchInPage('/api/tagged')).toBe(200);
    expect(requests.at(-1)).toMatchObject({
      url: '/api/tagged',
      headers: { 'x-custom-header': 'e2e' },
    });

    await call('intercept_request', { urlPattern: '**/api/blocked', action: 'block' });
    expect(await fetchInPage('/api/blocked')).toBe('failed');
    expect(requests.map(({ url }) => url)).not.toContain('/api/blocked');

    await call('remove_interceptor');
    expect(await fetchInPage('/api/blocked')).toBe(200);
  });

  it('give up on a response that never ends', async () => {
    const answered = call('wait_for_response', { urlPattern: '/events', timeout: 1500 });
    await session.page.evaluate(() => {
      new EventSource('/events');
    });

    expect(await answered).toMatchObject({ status: 200, body: '', bodyIncomplete: true });
  });

  it('keep the images of a page from loading', async () => {
    await session.page.goto(baseUrl);
    expect(requests.map(({ url }) => url)).toContain('/picture.png');
    requests = [];

    expect(await call('block_resources', { types: ['image'] })).toMatchObject({ blocking: true });
    await session.page.goto(baseUrl);
    expect(requests.map(({ url }) => url)).toEqual(['/']);
    await call('remove_interceptor');
  });

  it('let an agent fill in a form, told what went wrong on the way', async () => {
    const steps = [
      { name: 'browser_navigate', arguments: { url: `${baseUrl}/?agent` } },
      { name: 'browser_click', arguments: { selector: '#missing' } },
      { name: 'browser_fill_form', arguments: { fields: { username: 'ada' } } },
      { name: 'browser_click', arguments: { selector: '#submit' } },
      { name: 'browser_get_text', arguments: { selector: '#form-result' } },
    ];
    const fake = await startFakeOllama(
      (messages) => {
        const done = messages.filter(({ role }) => role === 'tool').length;
        session.page.setDefaultTimeout(done === 1 ? 300 : 10_000);
        return done < steps.length
          ? { toolCalls: [steps[done]!] }
          : { content: messages.at(-1)!.content };
      },
      ['qwen2.5:0.5b']
    );
    const cogitator = new Cogitator({ llm: { providers: { ollama: { baseUrl: fake.url } } } });
    try {
      const result = await cogitator.run(
        new Agent({
          name: 'clerk',
          model: 'ollama/qwen2.5:0.5b',
          instructions: 'Fill in the form.',
          tools: browserTools(session),
        }),
        { input: 'Sign up as ada.' }
      );

      expect(result.output).toContain('Submitted: ada');
      expect(result.toolCalls.map(({ name }) => name)).toEqual(steps.map(({ name }) => name));
      const answers = result.messages.filter(({ role }) => role === 'tool');
      expect(String(answers[1]!.content)).toMatch(/timeout/i);
      expect(fake.requests[0]!.tools).toHaveLength(browserTools(session).length);
    } finally {
      await cogitator.close();
      await fake.close();
    }
  });
});
