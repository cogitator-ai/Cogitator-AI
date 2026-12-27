import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import type { DocumentLoader } from '@cogitator-ai/types';
import { CSVLoader } from '../loaders/csv-loader';
import { HTMLLoader } from '../loaders/html-loader';
import { JSONLLoader } from '../loaders/jsonl-loader';
import { JSONLoader } from '../loaders/json-loader';
import { MarkdownLoader } from '../loaders/markdown-loader';
import { TextLoader } from '../loaders/text-loader';

let TEST_DIR: string;

beforeAll(() => {
  TEST_DIR = mkdtempSync(join(tmpdir(), 'cogitator-rag-loaders-'));
});
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));

function write(name: string, content: string): string {
  const file = join(TEST_DIR, name);
  writeFileSync(file, content);
  return file;
}

const contents = async (loader: DocumentLoader, source: string) =>
  (await loader.load(source)).map((doc) => doc.content);

describe('TextLoader and MarkdownLoader', () => {
  it('load one file as one document', async () => {
    const text = write('single.txt', 'Hello world');
    const markdown = write('doc.md', '# Title\n\nContent here.');

    expect(await new TextLoader().load(text)).toEqual([
      { id: expect.any(String), content: 'Hello world', source: text, sourceType: 'text' },
    ]);
    expect(await new MarkdownLoader().load(markdown)).toEqual([
      {
        id: expect.any(String),
        content: '# Title\n\nContent here.',
        source: markdown,
        sourceType: 'markdown',
      },
    ]);
  });

  it('load the files of their type in a folder in sorted order, without subfolders', async () => {
    const dir = join(TEST_DIR, 'mixed');
    mkdirSync(join(dir, 'folder.txt'), { recursive: true });
    mkdirSync(join(dir, 'folder.md'));
    for (const name of ['z.txt', 'm.TEXT', 'b.mdx', 'a.md', 'skip.json', 'txt']) {
      writeFileSync(join(dir, name), name);
    }

    expect(await contents(new TextLoader(), dir)).toEqual(['m.TEXT', 'txt', 'z.txt']);
    expect(await contents(new MarkdownLoader(), dir)).toEqual(['a.md', 'b.mdx']);
  });

  it('fail on a source that is not there', async () => {
    await expect(new TextLoader().load(join(TEST_DIR, 'nope.txt'))).rejects.toThrow('ENOENT');
  });
});

describe('a byte order mark at the start of a file', () => {
  it.each([
    ['text', new TextLoader(), 'bom.txt', 'hi', 'hi'],
    [
      'Markdown',
      new MarkdownLoader({ stripFrontmatter: true }),
      'bom.md',
      '---\na: b\n---\nhi',
      'hi',
    ],
    ['JSON', new JSONLoader(), 'bom.json', '{"text":"hi"}', 'hi'],
    ['JSON lines', new JSONLLoader(), 'bom.jsonl', '{"text":"hi"}\n', 'hi'],
    ['CSV', new CSVLoader({ contentColumn: 'text' }), 'bom.csv', 'text,x\nhi,1', 'hi'],
    ['HTML', new HTMLLoader(), 'bom.html', 'hi', 'hi'],
  ])('is not part of the %s', async (_type, loader, name, text, expected) => {
    expect(await contents(loader, write(name, `\uFEFF${text}`))).toEqual([expected]);
  });
});

describe('MarkdownLoader frontmatter', () => {
  const text = [
    '---',
    'title: My Doc: part two',
    "quote: it's fine",
    'motto: "Big" idea',
    'published date: 2026-01-02',
    'tags:',
    '  - one',
    '---',
    'Body --- text.',
  ];

  it.each([
    ['unix', '\n'],
    ['windows', '\r\n'],
  ])('becomes metadata when asked to, with %s line ends', async (name, eol) => {
    const file = write(`front-${name}.md`, text.join(eol));

    const [doc] = await new MarkdownLoader({ stripFrontmatter: true }).load(file);

    expect(doc!.content).toBe('Body --- text.');
    expect(doc!.metadata).toEqual({
      title: 'My Doc: part two',
      quote: "it's fine",
      motto: '"Big" idea',
      'published date': '2026-01-02',
    });
  });

  it('stays in the text otherwise', async () => {
    const file = write('keep.md', text.join('\n'));
    expect(await contents(new MarkdownLoader(), file)).toEqual([text.join('\n')]);
  });

  it('is not looked for in the middle of a text', async () => {
    const file = write('rule.md', 'Intro\n---\na: b\n---\nEnd');
    expect(await new MarkdownLoader({ stripFrontmatter: true }).load(file)).toMatchObject([
      { content: 'Intro\n---\na: b\n---\nEnd' },
    ]);
  });
});

describe('JSONLoader', () => {
  it('loads each item of an array, with the content and metadata fields asked for', async () => {
    const file = write(
      'array.json',
      JSON.stringify([
        { text: 'ignored', message: 'First', author: 'Alice', secret: 1 },
        { message: { rich: true } },
        { text: 'no message', author: 'Bob' },
      ])
    );

    const docs = await new JSONLoader({
      contentField: 'message',
      metadataFields: ['author'],
    }).load(file);

    expect(docs.map((doc) => [doc.content, doc.metadata])).toEqual([
      ['First', { author: 'Alice' }],
      [JSON.stringify({ rich: true }, null, 2), undefined],
      ['no message', { author: 'Bob' }],
    ]);
    expect(new Set(docs.map((doc) => doc.id)).size).toBe(3);
    expect(docs[0]).toMatchObject({ source: file, sourceType: 'json' });
  });

  it.each([
    ['content before text and body', { body: 'b', text: 't', content: 'c' }, 'c'],
    ['text before body', { body: 'b', text: 't' }, 't'],
    ['body', { body: 'b' }, 'b'],
    ['the whole object without any of them', { foo: 1 }, JSON.stringify({ foo: 1 }, null, 2)],
  ])('takes %s', async (_case, item, expected) => {
    expect(await contents(new JSONLoader(), write('one.json', JSON.stringify(item)))).toEqual([
      expected,
    ]);
  });

  it('loads primitive items as their text', async () => {
    const file = write('primitives.json', JSON.stringify([42, 'hello', true, null]));
    expect(await contents(new JSONLoader(), file)).toEqual(['42', 'hello', 'true', 'null']);
  });

  it('loads an item that is a list as JSON', async () => {
    const file = write('lists.json', JSON.stringify([[{ role: 'user', text: 'hi' }], ['a']]));
    expect((await contents(new JSONLoader(), file)).map((text) => JSON.parse(text))).toEqual([
      [{ role: 'user', text: 'hi' }],
      ['a'],
    ]);
  });

  it('names the file it cannot parse', async () => {
    const file = write('broken.json', '{"a": ');
    await expect(new JSONLoader().load(file)).rejects.toThrow(`failed to parse "${file}"`);
  });
});

describe('CSVLoader', () => {
  it('loads a document per row with its content and metadata columns', async () => {
    const file = write(
      'data.csv',
      'name,content,age\nAlice,"Hello, ""world""\nagain",30\n\nBob,Goodbye,25\n'
    );

    const docs = await new CSVLoader({
      contentColumn: 'content',
      metadataColumns: ['name', 'age', 'height'],
    }).load(file);

    expect(docs.map((doc) => [doc.content, doc.metadata])).toEqual([
      ['Hello, "world"\nagain', { name: 'Alice', age: '30', row: 1 }],
      ['Goodbye', { name: 'Bob', age: '25', row: 2 }],
    ]);
    expect(docs[0]).toMatchObject({ source: file, sourceType: 'csv' });
    expect(docs[0]!.id).not.toBe(docs[1]!.id);
  });

  it('takes the first column without a contentColumn, and a custom delimiter', async () => {
    const file = write('tabs.csv', 'col,1\tcol2\nfoo\tbar\n');
    expect(await contents(new CSVLoader({ delimiter: '\t' }), file)).toEqual(['foo']);
  });

  it('loads nothing from an empty file and refuses a column that is not there', async () => {
    const empty = write('empty.csv', '');
    const file = write('columns.csv', 'a,b\n1,2\n');

    expect(await new CSVLoader().load(empty)).toEqual([]);
    await expect(new CSVLoader({ contentColumn: 'text' }).load(file)).rejects.toThrow(
      'contentColumn "text" not found in CSV headers: a, b'
    );
  });
});

describe('HTMLLoader', () => {
  it('takes the text of the selected elements only', async () => {
    const file = write(
      'selector.html',
      '<title> </title><div id="nav">Menu</div>' +
        '<div class="content">Main  \t content\r\n here </div><p>x</p><div class="content">More</div>'
    );

    const docs = await new HTMLLoader({ selector: '.content' }).load(file);

    expect(docs).toEqual([
      {
        id: expect.any(String),
        content: 'Main content\nhere\n\nMore',
        source: file,
        sourceType: 'html',
      },
    ]);
  });

  it('takes the text once when the selector matches an element inside another', async () => {
    const file = write(
      'nested.html',
      '<article>a <div class="x">b</div></article><p class="x">c</p>'
    );
    expect(await contents(new HTMLLoader({ selector: 'article, .x' }), file)).toEqual([
      'a\nb\n\nc',
    ]);
  });

  it.each([
    ['<meta charset="windows-1251">', 'при'],
    ['<meta http-equiv="Content-Type" content="text/html; charset=windows-1251">', 'при'],
    ['<meta name="author" content="x"><meta charset=windows-1251>', 'при'],
    ['<script charset="windows-1251"></script>', '\uFFFD\uFFFD\uFFFD'],
  ])('reads the page in the charset it declares: %s', async (head, text) => {
    const file = join(TEST_DIR, 'charset.html');
    writeFileSync(file, Buffer.concat([Buffer.from(head), Buffer.from([0xef, 0xf0, 0xe8])]));
    expect(await contents(new HTMLLoader(), file)).toEqual([text]);
  });

  it('reads UTF-8 in a page that says UTF-16, as browsers do', async () => {
    const file = write('utf16.html', '<meta charset="utf-16"><p>при</p>');
    expect(await contents(new HTMLLoader(), file)).toEqual(['при']);
  });
});

interface MockPdfOptions {
  pages: string[];
  info?: Record<string, unknown>;
  failWith?: Error;
}

function mockPdfParse({ pages, info, failWith }: MockPdfOptions) {
  const destroy = vi.fn().mockResolvedValue(undefined);
  const getInfo = vi.fn().mockImplementation(async () => {
    if (failWith) throw failWith;
    return { total: pages.length, info, pages: [] };
  });
  const getText = vi.fn().mockImplementation(async (params?: { pageJoiner?: string }) => ({
    total: pages.length,
    pages: pages.map((text, i) => ({ num: i + 1, text })),
    text: pages.map((text) => `${text}\n${params?.pageJoiner ?? ''}\n\n`).join(''),
  }));
  const PDFParse = vi.fn().mockImplementation(function () {
    return { getInfo, getText, destroy };
  });

  vi.doMock('pdf-parse', () => ({ PDFParse }));
  return { PDFParse, getInfo, getText, destroy };
}

describe('PDFLoader', () => {
  afterEach(() => {
    vi.doUnmock('pdf-parse');
    vi.resetModules();
  });

  it('loads all pages as a single document by default', async () => {
    const mock = mockPdfParse({
      pages: ['Page one content', 'Page two content'],
      info: { Title: 'Test PDF' },
    });

    const { PDFLoader } = await import('../loaders/pdf-loader');
    const file = join(TEST_DIR, 'test.pdf');
    writeFileSync(file, 'fake pdf content');

    const loader = new PDFLoader();
    const docs = await loader.load(file);

    expect(docs).toHaveLength(1);
    expect(docs[0].content).toContain('Page one content');
    expect(docs[0].content).toContain('Page two content');
    expect(docs[0].content).not.toContain('-- 1 of 2 --');
    expect(docs[0].sourceType).toBe('pdf');
    expect(docs[0].source).toBe(file);
    expect(docs[0].metadata?.pages).toBe(2);
    expect(docs[0].metadata?.title).toBe('Test PDF');

    const [loadParams] = mock.PDFParse.mock.calls[0] as [{ data: Uint8Array }];
    expect(Buffer.from(loadParams.data).toString()).toBe('fake pdf content');
    expect(mock.destroy).toHaveBeenCalledOnce();
  });

  it('omits title when the PDF has none', async () => {
    mockPdfParse({ pages: ['Only page'], info: {} });

    const { PDFLoader } = await import('../loaders/pdf-loader');
    const file = join(TEST_DIR, 'untitled.pdf');
    writeFileSync(file, 'fake pdf');

    const docs = await new PDFLoader().load(file);

    expect(docs).toHaveLength(1);
    expect(docs[0].metadata).toEqual({ pages: 1 });
  });

  it('splits pages into separate documents when splitPages=true', async () => {
    const mock = mockPdfParse({
      pages: ['First page text', '  Second page text  ', 'Third page text'],
      info: { Title: 'Split PDF' },
    });

    const { PDFLoader } = await import('../loaders/pdf-loader');
    const file = join(TEST_DIR, 'split.pdf');
    writeFileSync(file, 'fake pdf');

    const loader = new PDFLoader({ splitPages: true });
    const docs = await loader.load(file);

    expect(docs).toHaveLength(3);
    expect(docs.map((d) => d.content)).toEqual([
      'First page text',
      'Second page text',
      'Third page text',
    ]);
    docs.forEach((doc, i) => {
      expect(doc.sourceType).toBe('pdf');
      expect(doc.source).toBe(file);
      expect(doc.metadata).toEqual({ pageNumber: i + 1, totalPages: 3, title: 'Split PDF' });
    });
    expect(new Set(docs.map((d) => d.id)).size).toBe(3);
    expect(mock.destroy).toHaveBeenCalledOnce();
  });

  it('skips blank pages and keeps their real page numbers', async () => {
    mockPdfParse({ pages: ['Intro', '   ', 'Outro'] });

    const { PDFLoader } = await import('../loaders/pdf-loader');
    const file = join(TEST_DIR, 'blank-page.pdf');
    writeFileSync(file, 'fake pdf');

    const docs = await new PDFLoader({ splitPages: true }).load(file);

    expect(docs.map((d) => [d.content, d.metadata?.pageNumber])).toEqual([
      ['Intro', 1],
      ['Outro', 3],
    ]);
  });

  it('falls back to a single page document when no page has text', async () => {
    mockPdfParse({ pages: ['', ' '] });

    const { PDFLoader } = await import('../loaders/pdf-loader');
    const file = join(TEST_DIR, 'empty.pdf');
    writeFileSync(file, 'fake pdf');

    const docs = await new PDFLoader({ splitPages: true }).load(file);

    expect(docs).toHaveLength(1);
    expect(docs[0].metadata).toStrictEqual({ pageNumber: 1, totalPages: 2 });
  });

  it('wraps parse errors with the source path and still destroys the parser', async () => {
    const failure = new Error('Invalid PDF structure.');
    const mock = mockPdfParse({ pages: [], failWith: failure });

    const { PDFLoader } = await import('../loaders/pdf-loader');
    const file = join(TEST_DIR, 'broken.pdf');
    writeFileSync(file, 'not a pdf');

    const error = await new PDFLoader().load(file).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      `PDFLoader: failed to parse "${file}": Invalid PDF structure.`
    );
    expect((error as Error).cause).toBe(failure);
    expect(mock.destroy).toHaveBeenCalledOnce();
  });

  it('throws an install hint when pdf-parse is missing', async () => {
    vi.doMock('pdf-parse', () => {
      throw new Error("Cannot find package 'pdf-parse'");
    });

    const { PDFLoader } = await import('../loaders/pdf-loader');
    const file = join(TEST_DIR, 'missing-dep.pdf');
    writeFileSync(file, 'fake pdf');

    await expect(new PDFLoader().load(file)).rejects.toThrow(
      'pdf-parse is required for PDFLoader. Install it: pnpm add pdf-parse'
    );
  });
});

describe('JSONLLoader', () => {
  it('loads one document per line, skipping blank lines', async () => {
    const file = join(TEST_DIR, 'chat.jsonl');
    writeFileSync(
      file,
      [
        JSON.stringify({ text: 'First message', author: 'Alice' }),
        ' \t',
        JSON.stringify({ text: 'Second message', author: 'Bob' }),
        '',
        JSON.stringify({ text: 'Third message', author: 'Charlie' }),
      ].join('\n')
    );

    const loader = new JSONLLoader({ contentField: 'text', metadataFields: ['author'] });
    const docs = await loader.load(file);

    expect(docs).toHaveLength(3);
    expect(docs[0].content).toBe('First message');
    expect(docs[0].metadata?.author).toBe('Alice');
    expect(docs[1].content).toBe('Second message');
    expect(docs[2].metadata?.author).toBe('Charlie');
  });

  it('keeps ids stable across loads, one per line', async () => {
    const file = join(TEST_DIR, 'stable-ids.jsonl');
    writeFileSync(
      file,
      [JSON.stringify({ content: 'a' }), JSON.stringify({ content: 'b' })].join('\r\n')
    );

    const loader = new JSONLLoader();
    const first = await loader.load(file);
    const second = await loader.load(file);

    expect(first).toHaveLength(2);
    expect(new Set(first.map((d) => d.id)).size).toBe(2);
    expect(second.map((d) => d.id)).toEqual(first.map((d) => d.id));
  });

  it('a broken line fails the load naming the line number', async () => {
    const file = join(TEST_DIR, 'broken.jsonl');
    writeFileSync(
      file,
      [
        JSON.stringify({ content: 'fine' }),
        '',
        '{"content": "not json',
        JSON.stringify({ content: 'fine again' }),
      ].join('\n')
    );

    const loader = new JSONLLoader();
    await expect(loader.load(file)).rejects.toThrow(/line 3/);
    await expect(loader.load(file)).rejects.toThrow(/broken\.jsonl/);
  });

  it('gives documents the source type json', async () => {
    const file = join(TEST_DIR, 'plain.ndjson');
    writeFileSync(file, JSON.stringify({ body: 'from ndjson' }));
    const docs = await new JSONLLoader().load(file);
    expect(docs[0]).toMatchObject({ sourceType: 'json', content: 'from ndjson' });
  });
});
