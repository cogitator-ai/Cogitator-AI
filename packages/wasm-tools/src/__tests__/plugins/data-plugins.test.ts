import { describe, it, expect } from 'vitest';
import { pluginCall, runPlugin } from '../helpers/run-plugin';

const calc = pluginCall<{ result: number | null; expression: string; error?: string }>(
  'calc',
  'calculate'
);
const json = pluginCall<{ result: unknown; type: string; found?: boolean; error?: string }>(
  'json',
  'process'
);
const csv = pluginCall<{
  result: string[][] | string;
  rowCount: number;
  columnCount: number;
  headers?: string[];
  error?: string;
}>('csv', 'csv');
const xml = pluginCall<{ result: unknown; type: string; error?: string }>('xml', 'xml');
const units = pluginCall<{
  value: number | null;
  from: string;
  to: string;
  category: string;
  error?: string;
}>('units', 'units');

describe('calc plugin', () => {
  it.each([
    ['2 + 3 * 4', 14],
    ['(2 + 3) * 4', 20],
    ['-(2 + 3)', -5],
    ['10 % 4', 2],
    ['.5 + 2.', 2.5],
    ['7 / 2', 3.5],
    ['10 - 4 - 3', 3],
    ['2 - -3', 5],
    ['+4 / 2 * 3', 6],
    ['((1))', 1],
    [' 1 + 1\n', 2],
  ])('evaluates %s', (expression, expected) => {
    expect(calc({ expression }).result).toBe(expected);
  });

  it('echoes the expression and reports errors', () => {
    const out = runPlugin<{ result: null; expression: string; error: string }>(
      'calc',
      'calculate',
      {
        expression: '1 / 0',
      }
    );
    expect(out.code).toBe(1);
    expect(out.output).toEqual({ result: null, expression: '1 / 0', error: 'Division by zero' });
  });

  it('rejects malformed numbers, trailing garbage and non-finite results', () => {
    expect(calc({ expression: '1.2.3' }).error).toBeDefined();
    expect(calc({ expression: '2 3' }).error).toContain('Unexpected token');
    expect(calc({ expression: '2 +' }).error).toContain('Unexpected end');
    for (const expression of ['(1', '1)', '()', '.', '', '1 % 0']) {
      expect(calc({ expression }).error, expression).toBeTruthy();
    }
    expect(calc({ expression: '2^3' }).error).toContain('Invalid characters');
    expect(calc({ expression: '9'.repeat(400) + '*10' }).error).toContain('finite');
  });
});

describe('json plugin', () => {
  const doc = JSON.stringify({
    store: {
      books: [
        { title: 'A', price: 10, tags: ['x'] },
        { title: 'B', price: 20, tags: [] },
        { title: 'C', price: 30 },
      ],
      'key.with.dots': 1,
    },
    total: 0,
    "a'b": 'quoted',
  });

  it('returns the parsed document without a query', () => {
    expect(json({ json: '[1,2]' })).toEqual({ result: [1, 2], type: 'array', found: true });
  });

  it.each([
    ['$.store.books[1].title', 'B'],
    ['store.books[-1].price', 30],
    ["$['store']['key.with.dots']", 1],
    ['$[ "store" ]["key.with.dots"]', 1],
    ["$['a\\'b']", 'quoted'],
    ['$.total', 0],
  ])('resolves single-value path %s', (query, expected) => {
    expect(json({ json: doc, query }).result).toEqual(expected);
  });

  it.each([
    ['$.store.books[*].title', ['A', 'B', 'C']],
    ['$..price', [10, 20, 30]],
    ['$.store.books[0:2].price', [10, 20]],
    ['$.store.books[::-1].title', ['C', 'B', 'A']],
    ['$.store.books.*.title', ['A', 'B', 'C']],
    ["$..['title']", ['A', 'B', 'C']],
    ['$..books[0].title', ['A']],
    ['$.store.books[-2:].title', ['B', 'C']],
    ['$.store.books[:-2].title', ['A']],
    ['$.store.books[1:99].title', ['B', 'C']],
    ['$.store.books[::2].title', ['A', 'C']],
    ['$.store.books[1::-1].title', ['B', 'A']],
    ['$.store.books[9:0:-1].title', ['C', 'B']],
    ['$.store.books[-9:1].title', ['A']],
    ['$.store.books[9:-9:-1].title', ['C', 'B', 'A']],
    ['$.store.books[0].*', ['A', 10, ['x']]],
    ['$.store.books[0:1]..*', ['A', 10, ['x'], 'x']],
    ['$.store.books[0:1]..[*]', ['A', 10, ['x'], 'x']],
    ['$..books[0]..[0]', ['x']],
    ['$.store.books..[0].title', ['A']],
  ])('resolves multi-value path %s', (query, expected) => {
    expect(json({ json: doc, query })).toEqual({ result: expected, type: 'array', found: true });
  });

  it.each(['$.store.missing', '$.store.books[3]', '$.store.books[-4]', '$.store[0]', '$.toString'])(
    'reports %s as missing',
    (query) => {
      expect(json({ json: doc, query })).toEqual({ result: null, type: 'undefined', found: false });
    }
  );

  it('tells a null value from a missing one, and an empty search from an error', () => {
    expect(json({ json: '{"a":null}', query: '$.a' })).toEqual({
      result: null,
      type: 'null',
      found: true,
    });
    expect(json({ json: doc, query: '$..missing' })).toEqual({
      result: [],
      type: 'array',
      found: false,
    });
  });

  it('rejects unsupported syntax and invalid JSON', () => {
    expect(json({ json: doc, query: '$.store.books[?(@.price>10)]' }).error).toContain(
      'Unsupported'
    );
    for (const query of [
      '$.',
      '$..',
      '$[',
      "$['a",
      "$['a'",
      "$['a','b']",
      '$[0:1:0]',
      '$x',
      '$.a]b[',
    ]) {
      expect(json({ json: doc, query }).error, query).toBeTruthy();
    }
    expect(json({ json: '{bad', query: '$' }).type).toBe('error');
    expect(json({ json: { a: 1 } }).error).toContain('must be a string');
  });
});

describe('csv plugin', () => {
  it('parses RFC 4180 quoting, CRLF and BOM', () => {
    const out = csv({
      data: '﻿name,quote\r\n"Smith, J","He said ""hi"""\r\nDoe,"multi\nline"',
      operation: 'parse',
      headers: true,
    });
    expect(out.headers).toEqual(['name', 'quote']);
    expect(out.result).toEqual([
      ['Smith, J', 'He said "hi"'],
      ['Doe', 'multi\nline'],
    ]);
  });

  it('treats quotes inside unquoted fields literally', () => {
    expect(csv({ data: '5" screen,ok', operation: 'parse' }).result).toEqual([['5" screen', 'ok']]);
  });

  it('keeps a trailing empty field and supports explicit header names', () => {
    const out = csv({ data: 'a,b,\n1,2,', operation: 'parse', headers: ['x', 'y', 'z'] });
    expect(out.headers).toEqual(['x', 'y', 'z']);
    expect(out.result).toEqual([
      ['a', 'b', ''],
      ['1', '2', ''],
    ]);
  });

  it('fails on unterminated quotes and garbage after a closing quote', () => {
    expect(csv({ data: '"abc,def', operation: 'parse' }).error).toContain('Unterminated');
    expect(csv({ data: '"abc"def', operation: 'parse' }).error).toContain('after closing quote');
  });

  it('stringifies with escaping and JSON-encodes objects', () => {
    const out = csv({
      data: [
        ['a,b', 'say "x"', null, 3, { k: 1 }],
        ['line\nbreak', true],
      ],
      operation: 'stringify',
      headers: ['c1', 'c2', 'c3', 'c4', 'c5'],
    });
    expect(out.result).toBe('c1,c2,c3,c4,c5\n"a,b","say ""x""",,3,"{""k"":1}"\n"line\nbreak",true');
  });

  it('counts rows and columns and skips blank lines', () => {
    expect(csv({ data: 'a,b\r\r\n1,2\n\n3,4\n', operation: 'parse', headers: true })).toEqual({
      result: [
        ['1', '2'],
        ['3', '4'],
      ],
      headers: ['a', 'b'],
      rowCount: 2,
      columnCount: 2,
    });
    expect(csv({ data: '', operation: 'parse', headers: true })).toMatchObject({
      result: [],
      rowCount: 0,
      columnCount: 0,
    });
  });

  it('reads back what it wrote with another delimiter and quote', () => {
    const rows = [
      ['a;b', "it's", 'line\r\nbreak', '', 'plain,comma'],
      ['', '', '', '', 'x'],
    ];
    const dialect = { delimiter: ';', quote: "'" };
    const written = csv({ data: rows, operation: 'stringify', ...dialect }).result;
    expect(written).toBe("'a;b';'it''s';'line\r\nbreak';;plain,comma\n;;;;x");
    expect(csv({ data: written, operation: 'parse', ...dialect }).result).toEqual(rows);
  });

  it('keeps rows of one empty field, which are not blank lines', () => {
    const rows = [['a'], [''], ['b'], ['']];
    const written = csv({ data: rows, operation: 'stringify', headers: [''] }).result;
    expect(written).toBe('""\na\n""\nb\n""');
    expect(csv({ data: written, operation: 'parse', headers: true })).toMatchObject({
      result: rows,
      headers: [''],
    });
  });

  it('doubles a quote character that means something in a replacement', () => {
    const written = csv({ data: [['a$,b']], operation: 'stringify', quote: '$' }).result;
    expect(written).toBe('$a$$,b$');
    expect(csv({ data: written, operation: 'parse', quote: '$' }).result).toEqual([['a$,b']]);
  });

  it.each([
    [{ operation: 'parse', data: 'a', delimiter: ';;' }, 'single character'],
    [{ operation: 'parse', data: 'a', quote: '' }, 'single character'],
    [{ operation: 'parse', data: 'a', delimiter: '\n' }, 'line breaks'],
    [{ operation: 'parse', data: 'a', quote: '\r' }, 'line breaks'],
    [{ operation: 'stringify', data: ['a'] }, 'array of rows'],
    [{ operation: 'stringify', data: [], headers: true }, 'column names'],
    [{ operation: 'sort', data: 'a' }, 'Unknown operation'],
  ])('refuses %j', (input, message) => {
    expect(csv(input).error).toContain(message);
  });

  it('validates data shape per operation', () => {
    expect(csv({ data: [['x']], operation: 'parse' }).error).toContain('CSV string');
    expect(csv({ data: 'x', operation: 'stringify' }).error).toContain('array of rows');
    expect(csv({ data: 'x', operation: 'parse', delimiter: '"' }).error).toContain('different');
  });
});

describe('xml plugin', () => {
  const doc =
    '<?xml version="1.0"?><!DOCTYPE lib [<!ENTITY x "y">]><lib><shelf id="1"><book lang="en">A &amp; B</book>' +
    '<book lang="de">C</book></shelf><shelf id="2"><box><book lang="fr">D &#x1F600;</book></box></shelf></lib>';

  it('supports absolute paths starting at the root element', () => {
    const out = xml({ xml: doc, query: '/lib/shelf' });
    expect(out.type).toBe('array');
    expect(out.result).toHaveLength(2);
  });

  it('supports descendant search, indexes, attributes and text()', () => {
    expect(xml({ xml: doc, query: '//book' }).result).toHaveLength(3);
    expect(xml({ xml: doc, query: '//book/@lang' }).result).toEqual(['en', 'de', 'fr']);
    expect(xml({ xml: doc, query: '/lib/shelf[2]/@id' }).result).toBe('2');
    expect(xml({ xml: doc, query: '//box/book/text()' }).result).toBe('D 😀');
    expect(xml({ xml: doc, query: 'shelf[1]/book[1]/text()' }).result).toBe('A & B');
    expect(xml({ xml: doc, query: '/lib/*' }).result).toHaveLength(2);
  });

  it('reports empty results explicitly', () => {
    expect(xml({ xml: doc, query: '//missing' })).toEqual({ result: null, type: 'empty' });
  });

  it('keeps literal ampersands that are not entities', () => {
    const out = xml({ xml: '<a>AT&T rocks; ok</a>', query: '/a/text()' });
    expect(out.result).toBe('AT&T rocks; ok');
  });

  it('decodes entities in text and attributes, and leaves those it does not know', () => {
    const attribute = (value: string) => xml({ xml: `<a x="${value}"/>`, query: '/a/@x' }).result;
    expect(attribute('&lt;&gt;&amp;&quot;&apos;&#65;&#x42;')).toBe('<>&"\'AB');
    expect(attribute('&custom; & &;')).toBe('&custom; & &;');
    expect(attribute('&amp;lt;')).toBe('&lt;');
    for (const reference of ['&#0;', '&#xD800;', '&#x110000;']) {
      expect(xml({ xml: `<a>${reference}</a>` }).error).toContain('Invalid character reference');
    }
  });

  it('keeps CDATA as text, markup and entities untouched', () => {
    const out = xml({ xml: '<a>1 <![CDATA[<b>&amp;</b>]]></a>', query: '/a/text()' });
    expect(out.result).toBe('1 <b>&amp;</b>');
  });

  it.each([
    ['<p>Hello <b>big</b> world</p>', 'Hello big world'],
    ['<p>\n  Hello <b> big</b><i> <u>x</u> </i>\n</p>', 'Hello  big x '],
    ['<p>a<!-- c --> b</p>', 'a b'],
    ['<p>\n  alone\n</p>', 'alone'],
    ['<p>\n  <b>x</b>\n  <b>y</b>\n</p>', 'xy'],
  ])('keeps the spaces of a text and drops those of the layout in %j', (document, text) => {
    expect(xml({ xml: document, query: '/p/text()' }).result).toBe(text);
  });

  it('has no nodes for the layout between elements', () => {
    const out = xml({ xml: '<a>\n  <b> </b>\n  <c>\n 1 </c>\n</a>' });
    expect(out.result).toMatchObject({
      children: [
        { name: 'b', children: [] },
        { name: 'c', children: [{ type: 'text', value: '1' }] },
      ],
    });
  });

  it('never expands an entity a document declares', () => {
    const bomb = '<!DOCTYPE a [<!ENTITY x "xxxx"><!ENTITY y "&x;&x;">]><a>&y;</a>';
    expect(xml({ xml: bomb, query: '/a/text()' }).result).toBe('&y;');
  });

  it('reads attributes in either quote, without a value, and all with @*', () => {
    const doc = `<a one = 'say "x"' flag two="2"/>`;
    expect(xml({ xml: doc, query: '/a/@*' }).result).toEqual(['say "x"', 'true', '2']);
    expect(xml({ xml: doc, query: '/a/@toString' })).toEqual({ result: null, type: 'empty' });
  });

  it('refuses queries it cannot read', () => {
    expect(xml({ xml: doc, query: '/lib/shelf[0]' }).error).toContain('1-based');
    expect(xml({ xml: doc, query: '/lib/shelf[last()]' }).error).toContain('Invalid query');
    expect(xml({ xml: doc, query: '  ' }).error).toContain('Empty query');
  });

  it.each([
    ['', 'Empty document'],
    ['<!-- only -->', 'Empty document'],
    ['<!-- open', 'Unclosed comment'],
    ['<a><![CDATA[open</a>', 'Unclosed CDATA'],
    ['<?pi <a/>', 'Unclosed processing instruction'],
    ['<!DOCTYPE a', 'Unclosed declaration'],
    ['</a>', 'Unexpected closing tag'],
    ['<>', 'Expected element name'],
    ['<a x=1/>', 'Expected quote'],
    ['<a "x"/>', 'Invalid attribute name'],
    ['<a / >', 'Expected >'],
    ['<a></a x>', 'Expected >'],
    ['text<a/>', 'outside the root'],
  ])('refuses %j', (document, message) => {
    expect(xml({ xml: document }).error).toContain(message);
  });

  it('rejects malformed documents', () => {
    expect(xml({ xml: '<a><b>text</a>' }).error).toContain('Mismatched');
    expect(xml({ xml: '<a><b>text' }).error).toContain('Unclosed element');
    expect(xml({ xml: '<a/><b/>' }).error).toContain('Multiple root');
    expect(xml({ xml: '<a x="1></a>' }).error).toContain('Unterminated attribute');
    expect(xml({ xml: '<a/>trailing' }).error).toContain('outside the root');
  });

  it('skips processing instructions and comments inside elements', () => {
    const out = xml({ xml: '<a><?pi data?><!-- c --><b>1</b></a>', query: '/a/b/text()' });
    expect(out.result).toBe('1');
  });
});

describe('units plugin', () => {
  it.each([
    [1000, 'mm', 'm', 1],
    [100, 'cm', 'm', 1],
    [1, 'km', 'm', 1000],
    [12, 'in', 'ft', 1],
    [1, 'ft', 'in', 12],
    [3, 'ft', 'yd', 1],
    [1, 'mi', 'ft', 5280],
    [1, 'in', 'cm', 2.54],
    [1, 'yd', 'm', 0.9144],
  ])('converts length: %d %s -> %s = %d', (value, from, to, expected) => {
    const out = units({ value, from, to });
    expect(out.category).toBe('length');
    expect(out.from).toBe(from);
    expect(out.to).toBe(to);
    expect(out.value).toBe(expected);
  });

  it.each([
    [1000, 'mg', 'g', 1],
    [1000, 'g', 'kg', 1],
    [1000, 'kg', 't', 1],
    [16, 'oz', 'lb', 1],
    [1, 'lb', 'g', 453.59237],
  ])('converts mass: %d %s -> %s = %d', (value, from, to, expected) => {
    const out = units({ value, from, to });
    expect(out.category).toBe('mass');
    expect(out.value).toBe(expected);
  });

  it.each([
    [0, 'C', 'F', 32],
    [100, 'C', 'F', 212],
    [-40, 'C', 'F', -40],
    [32, 'F', 'C', 0],
    [212, 'F', 'C', 100],
    [-40, 'F', 'C', -40],
    [0, 'C', 'K', 273.15],
    [273.15, 'K', 'C', 0],
    [32, 'F', 'K', 273.15],
    [273.15, 'K', 'F', 32],
    [0, 'K', 'F', -459.67],
    [-459.67, 'F', 'K', 0],
  ])('converts temperature with offsets: %d %s -> %s = %d', (value, from, to, expected) => {
    const out = units({ value, from, to });
    expect(out.category).toBe('temperature');
    expect(out.value).toBe(expected);
  });

  it.each([
    [1000, 'ml', 'l', 1],
    [3, 'tsp', 'tbsp', 1],
    [16, 'tbsp', 'cup', 1],
    [16, 'cup', 'US gallon', 1],
    [1, 'US gallon', 'l', 3.785411784],
    [1, 'imperial gallon', 'l', 4.54609],
    [1, 'imperial gallon', 'US gallon', 1.2009499255],
  ])('converts volume: %d %s -> %s = %d', (value, from, to, expected) => {
    const out = units({ value, from, to });
    expect(out.category).toBe('volume');
    expect(out.value).toBe(expected);
  });

  it.each([
    [1, 'm/s', 'km/h', 3.6],
    [36, 'km/h', 'm/s', 10],
    [1, 'mph', 'm/s', 0.44704],
    [1, 'knot', 'km/h', 1.852],
  ])('converts speed: %d %s -> %s = %d', (value, from, to, expected) => {
    const out = units({ value, from, to });
    expect(out.category).toBe('speed');
    expect(out.value).toBe(expected);
  });

  it.each([
    [1, 'KB', 'B', 1000],
    [1, 'KiB', 'B', 1024],
    [1, 'MB', 'KB', 1000],
    [1, 'MiB', 'KiB', 1024],
    [1, 'GB', 'MB', 1000],
    [1, 'GiB', 'MiB', 1024],
    [1, 'TB', 'GB', 1000],
    [1, 'TiB', 'GiB', 1024],
    [1, 'GiB', 'GB', 1.073741824],
    [1000, 'MB', 'GiB', 0.931322574615],
  ])(
    'distinguishes decimal and binary data units: %d %s -> %s = %d',
    (value, from, to, expected) => {
      const out = units({ value, from, to });
      expect(out.category).toBe('data');
      expect(out.value).toBe(expected);
    }
  );

  it('rejects lowercase or bit-style data abbreviations', () => {
    for (const unit of ['b', 'Mb', 'mb', 'kb', 'gb', 'tb', 'kib', 'mib']) {
      const res = runPlugin<{ error?: string }>('units', 'units', {
        value: 1,
        from: unit,
        to: 'B',
      });
      expect(res.code).toBe(1);
      expect(res.output.error).toContain(`Unknown unit "${unit}". Supported units:`);
    }
  });

  it('refuses a result that overflows a number instead of answering 0', () => {
    const res = runPlugin<{ error?: string }>('units', 'units', {
      value: 1e300,
      from: 'TiB',
      to: 'B',
    });
    expect(res.code).toBe(1);
    expect(res.output.error).toContain('out of the range');
  });

  it('rejects cross-category conversions and lists supported units', () => {
    const res = runPlugin<{ error?: string }>('units', 'units', {
      value: 1,
      from: 'kg',
      to: 'm',
    });
    expect(res.code).toBe(1);
    expect(res.output.error).toContain('mass');
    expect(res.output.error).toContain('length');
    expect(res.output.error).toContain('kg');
    expect(res.output.error).toContain('km');
  });

  it('rejects unknown units and lists supported categories and units', () => {
    const res = runPlugin<{ error?: string }>('units', 'units', {
      value: 1,
      from: 'furlong',
      to: 'm',
    });
    expect(res.code).toBe(1);
    expect(res.output.error).toContain('Unknown unit "furlong". Supported units:');
    expect(res.output.error).toContain('length');
    expect(res.output.error).toContain('temperature');
    expect(res.output.error).toContain('data');
  });
});
