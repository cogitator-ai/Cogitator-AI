import { describe, it, expect } from 'vitest';
import { pluginCall, runPlugin } from '../helpers/run-plugin';

const markdown = pluginCall<{ html: string; error?: string }>('markdown', 'markdown');
const regex = pluginCall<{ result: unknown; matchCount?: number; error?: string }>(
  'regex',
  'regex'
);
const datetime = pluginCall<{
  result: string | number;
  iso: string;
  unix: number;
  formatted?: string;
  error?: string;
}>('datetime', 'datetime');
const diff = pluginCall<{ diff: string; additions: number; deletions: number; error?: string }>(
  'diff',
  'diff'
);
const slug = pluginCall<{ slug: string; error?: string }>('slug', 'slug');
const textcase = pluginCall<{ result: string; words: string[]; error?: string }>(
  'textcase',
  'textcase'
);
const validate = pluginCall<{ valid: boolean; normalized?: string; error?: string }>(
  'validation',
  'validate'
);

describe('markdown plugin', () => {
  it('neutralizes dangerous URL schemes when sanitizing', () => {
    const html = markdown({
      markdown: '[a](javascript:alert(1)) ![i](data:text/html,x) [b](JaVaScRiPt:alert(1))',
    }).html;
    expect(html).not.toMatch(/javascript:|data:/i);
    expect(html).toContain('<a href="#">a</a>');
    expect(html).toContain('<img src="#" alt="i">');
  });

  it.each([
    ['[a](java\u0001script:alert(1))', '<a href="#">a</a>'],
    ['[a](<javascript:alert(1)>)', '<a href="#">a</a>'],
    ['[a](/x?q="onclick="x)', '<a href="/x?q=&quot;onclick=&quot;x">a</a>'],
    ['[a](/x "t<i>")', '<a href="/x" title="t&lt;i&gt;">a</a>'],
    [`![a" onerror="x](/i.png)`, '<img src="/i.png" alt="a&quot; onerror=&quot;x">'],
    [`\`<img onerror='x'>\``, '<code>&lt;img onerror=&#39;x&#39;&gt;</code>'],
    ['\\<b\\>', '&lt;b&gt;'],
    ['\uE0000\uE000 <b>', '0 &lt;b&gt;'],
    [
      '[a](https://x.com/foo\\_bar "a \\* b")',
      '<a href="https://x.com/foo_bar" title="a * b">a</a>',
    ],
    ['![the `<run>` x\\_](a\\_b.png)', '<img src="a_b.png" alt="the &lt;run&gt; x_">'],
    ['[a](java`script:`alert)', '<a href="#">a</a>'],
  ])('lets nothing in %j out as markup of its own', (markup, html) => {
    expect(markdown({ markdown: markup }).html).toBe(`<p>${html}</p>`);
  });

  it('escapes HTML in every block', () => {
    const html = markdown({
      markdown: '# <i>\n\n> <i>\n\n- <i>\n\n1. <i>\n\n| <i> |\n|---|\n| <i> |\n\n```<i>\n<i>',
    }).html;
    expect(html).not.toContain('<i>');
    expect(html.match(/&lt;i&gt;/g)).toHaveLength(8);
  });

  it('keeps safe and relative links, including parentheses in URLs', () => {
    const html = markdown({
      markdown: '[w](https://en.wikipedia.org/wiki/Foo_(bar)) [r](/docs?a=1&b=2) <https://x.com>',
    }).html;
    expect(html).toContain('<a href="https://en.wikipedia.org/wiki/Foo_(bar)">w</a>');
    expect(html).toContain('<a href="/docs?a=1&amp;b=2">r</a>');
    expect(html).toContain('<a href="https://x.com">https://x.com</a>');
  });

  it('escapes code fence languages and code content', () => {
    const html = markdown({ markdown: '```js" onmouseover="x\n<b>hi</b>\n```' }).html;
    expect(html).toBe('<pre><code class="language-js&quot;">&lt;b&gt;hi&lt;/b&gt;</code></pre>');
  });

  it('escapes raw HTML when sanitizing and passes it through otherwise', () => {
    expect(markdown({ markdown: '<script>x</script>' }).html).toBe(
      '<p>&lt;script&gt;x&lt;/script&gt;</p>'
    );
    expect(markdown({ markdown: '<b>raw</b>', options: { sanitize: false } }).html).toBe(
      '<p><b>raw</b></p>'
    );
  });

  it('does not apply emphasis inside code spans or intraword underscores', () => {
    const html = markdown({ markdown: 'my_var_name `a*b*c` *em* __strong__ \\*lit\\*' }).html;
    expect(html).toBe(
      '<p>my_var_name <code>a*b*c</code> <em>em</em> <strong>strong</strong> *lit*</p>'
    );
  });

  it('renders GFM tables only with a separator row, keeping empty cells and alignment', () => {
    const html = markdown({ markdown: '| a | b | c |\n|:--|--:|:-:|\n| 1 | | 3 |' }).html;
    expect(html).toContain('<th style="text-align:left">a</th>');
    expect(html).toContain('<td style="text-align:right"></td>');
    expect(html).toContain('<td style="text-align:center">3</td>');

    expect(markdown({ markdown: 'a | b\nc | d' }).html).toBe('<p>a | b c | d</p>');
    expect(markdown({ markdown: 'a | b\n--|--', options: { gfm: false } }).html).toBe(
      '<p>a | b --|--</p>'
    );
    expect(markdown({ markdown: 'a \\| b | c\n--|--\n1' }).html).toContain('<th>a | b</th>');
  });

  it('supports ordered list start numbers, closing hashes and spaced rules', () => {
    expect(markdown({ markdown: '3. three\n4. four' }).html).toBe(
      '<ol start="3">\n<li>three</li>\n<li>four</li>\n</ol>'
    );
    expect(markdown({ markdown: '## Title ##' }).html).toBe('<h2>Title</h2>');
    expect(markdown({ markdown: '* * *' }).html).toBe('<hr>');
  });

  it('ends a block where the next one starts', () => {
    expect(
      markdown({ markdown: 'text\r\nmore\n- a\n* b\n1. c\n> q\n> r\n# h\n---\nend' }).html
    ).toBe(
      [
        '<p>text more</p>',
        '<ul>\n<li>a</li>\n<li>b</li>\n</ul>',
        '<ol>\n<li>c</li>\n</ol>',
        '<blockquote><p>q r</p></blockquote>',
        '<h1>h</h1>',
        '<hr>',
        '<p>end</p>',
      ].join('\n')
    );
  });
});

describe('regex plugin', () => {
  it('runs match operations', () => {
    expect(
      regex({ text: 'a1b22c333', pattern: '\\d+', flags: 'g', operation: 'matchAll' }).matchCount
    ).toBe(3);
    expect(
      regex({ text: 'a-b', pattern: '-', operation: 'replace', replacement: '+' }).result
    ).toBe('a+b');
    expect(regex({ text: 'abc', pattern: 'x', operation: 'matchAll', limit: 0 }).result).toEqual(
      []
    );
  });

  it('returns matches with their place and named groups', () => {
    const first = { match: 'b2', index: 2, groups: { digit: '2' } };
    const input = { text: 'a-b2-c3', pattern: '[a-z](?<digit>\\d)' };
    expect(regex({ ...input, operation: 'match' })).toEqual({ result: first, matchCount: 1 });
    expect(regex({ ...input, operation: 'matchAll' }).result).toEqual([
      first,
      { match: 'c3', index: 5, groups: { digit: '3' } },
    ]);
    expect(regex({ ...input, operation: 'matchAll', limit: 1 }).result).toEqual([first]);
    expect(regex({ text: 'x', pattern: 'y', operation: 'match' })).toEqual({
      result: null,
      matchCount: 0,
    });
  });

  it('gets past empty matches', () => {
    expect(regex({ text: 'aab', pattern: 'a*', operation: 'matchAll' }).result).toMatchObject([
      { match: 'aa', index: 0 },
      { match: '', index: 2 },
      { match: '', index: 3 },
    ]);
  });

  it('replaces the first or every match, and splits up to a limit', () => {
    const input = { text: 'a-b-c', pattern: '-', operation: 'replace', replacement: '+' };
    expect(regex(input).result).toBe('a+b-c');
    expect(regex({ ...input, flags: 'g' }).result).toBe('a+b+c');
    expect(regex({ ...input, operation: 'split' }).result).toEqual(['a', 'b', 'c']);
    expect(regex({ ...input, operation: 'split', limit: 2 }).result).toEqual(['a', 'b']);
  });

  it.each([
    [{ operation: 'replace' }, 'replacement is required'],
    [{ operation: 'find' }, 'Unknown operation'],
    [{ operation: 'test', flags: 'k' }, 'flags'],
    [{ operation: 'test', pattern: '(' }, 'Invalid regular expression'],
    [{ operation: 'test', pattern: 'a'.repeat(1001) }, 'ReDoS'],
  ])('refuses %j', (input, message) => {
    expect(regex({ text: 'x', pattern: 'x', ...input }).error).toContain(message);
  });

  it.each([
    '(a+)+$',
    '(\\w+\\s?)+$',
    '((ab)*)+',
    '((a+)b)*',
    '((a{101})?)*',
    '(x+){2,}',
    '(?:a|b+)*c',
    '([a-z]+)*',
    '([^a]+)*',
    '([]a]+)*',
    '(\\)+)*',
    '[^](a+)+$',
    '(a{1,3})+',
    '(a?b?)+$',
    '(a|a)+$',
    '(a|aa)+$',
    '(\\w|\\d)*$',
    '(?:x|[a-f]|e)+$',
    '(ab|a|b)+$',
    '((?:a|b)|b)+$',
    '(?<name>\\u0061|a)+$',
    '(.|\\n|b)+$',
    '(a{100}b{100}c{100}d{100}e{100}f{100}g{100}h{100}i{100}j{100}k{100})+',
  ])('rejects catastrophic pattern %s', (pattern) => {
    expect(regex({ text: 'aaaa', pattern, operation: 'test' }).error).toContain('ReDoS');
  });

  it.each([
    '(\\d+)-(\\d+)-(\\w+)-(\\s*)',
    '(cat|dog)+',
    '[(]+\\)',
    '\\(a+\\)+',
    '(ab)+c',
    '(a{100})+',
    '([\\d*])+',
    '([\\w-]{1,63}\\.)+[a-z]{2,}',
    '(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+',
    '(in|long|lot)*;',
    '(foo|fob|f)+',
    '(?:[^"\\\\]|\\\\.)*',
    '(?=a|ab)(?:a\\b|\\Bb|^c$)+',
    '(a{x)+',
    '(a+)?b',
    '(a+){2,3}',
    '[(a+)+]',
  ])('accepts safe pattern %s', (pattern) => {
    expect(regex({ text: 'x', pattern, operation: 'test' }).error).toBeUndefined();
  });

  it.each([
    ['(a|A)+$', 'i', '(a|B)+$', 'i'],
    ['(a|A)+$', 'i', '(a|A)+$', ''],
    ['(.|\\n)+$', 's', '(.|\\n)+$', ''],
    ['(\\p{L}|\\u{41})+$', 'u', '(\\p{L}|\\u{31})+$', 'u'],
    [
      '([\\u4e00-\\u9fa5]|[\\u5000-\\u6000])+$',
      'u',
      '([\\u4e00-\\u4fff]|[\\u5000-\\u6000])+$',
      'u',
    ],
    ['([[a-z]--[b]]|c)+$', 'v', '([[a-z]--[b]]|b)+$', 'v'],
  ])('refuses %s with flags "%s" and accepts %s with "%s"', (bad, badFlags, good, goodFlags) => {
    const error = (pattern: string, flags: string) =>
      regex({ text: 'x', pattern, flags, operation: 'test' }).error;
    expect(error(bad, badFlags)).toContain('ReDoS');
    expect(error(good, goodFlags)).toBeUndefined();
  });

  it('decides about a long list of words at once', () => {
    const words = Array.from({ length: 120 }, (_, i) => `w${i.toString(36).padStart(2, '0')}x`);
    const started = performance.now();
    const out = regex({ text: 'w01x', pattern: `(${words.join('|')})+`, operation: 'test' });
    expect(out).toEqual({ result: true });
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe('datetime plugin', () => {
  it('clamps month and year arithmetic to the end of the month', () => {
    expect(
      datetime({ date: '2024-01-31T10:00:00Z', operation: 'add', amount: 1, unit: 'months' }).result
    ).toBe('2024-02-29T10:00:00.000Z');
    expect(
      datetime({ date: '2024-02-29', operation: 'add', amount: 1, unit: 'years' }).result
    ).toBe('2025-02-28T00:00:00.000Z');
    expect(
      datetime({ date: '2024-03-31', operation: 'subtract', amount: 1, unit: 'months' }).result
    ).toBe('2024-02-29T00:00:00.000Z');
  });

  it.each([
    [1, 'days', '2025-01-01T00:00:00.000Z'],
    [-366, 'days', '2023-12-31T00:00:00.000Z'],
    [1.5, 'hours', '2024-12-31T01:30:00.000Z'],
    [90, 'minutes', '2024-12-31T01:30:00.000Z'],
    [90, 'seconds', '2024-12-31T00:01:30.000Z'],
    [5, 'milliseconds', '2024-12-31T00:00:00.005Z'],
    [-13, 'months', '2023-11-30T00:00:00.000Z'],
  ])('adds %d %s', (amount, unit, result) => {
    expect(datetime({ date: '2024-12-31', operation: 'add', amount, unit })).toMatchObject({
      result,
      iso: result,
      unix: Math.floor(Date.parse(result) / 1000),
    });
  });

  it.each([
    [{ amount: 1.5, unit: 'months' }, 'integer'],
    [{ amount: 1, unit: 'weeks' }, 'Unknown unit'],
    [{ amount: 1 }, 'unit is required'],
    [{ unit: 'days' }, 'amount is required'],
    [{ amount: 1, unit: 'days', date: undefined }, 'date is required'],
  ])('refuses to add or subtract %j', (input, message) => {
    for (const operation of ['add', 'subtract']) {
      expect(datetime({ date: '2024-01-01', operation, ...input }).error).toContain(message);
    }
  });

  it.each([
    ['2024-05-01T12:30:00+05:30', '2024-05-01T07:00:00.000Z'],
    ['2023-12-31T24:00:00Z', '2024-01-01T00:00:00.000Z'],
    ['2023-02-28T24:00:00Z', '2023-03-01T00:00:00.000Z'],
    ['0099-12-31T24:00:00Z', '0100-01-01T00:00:00.000Z'],
    ['2024-05-01T12:30:00-0800', '2024-05-01T20:30:00.000Z'],
    ['2024-05-01T12:30+02', '2024-05-01T10:30:00.000Z'],
    ['2024-05-01T12:30:00.5z', '2024-05-01T12:30:00.500Z'],
    ['2024-01-01T24:00:00Z', '2024-01-02T00:00:00.000Z'],
    ['1714566600', '2024-05-01T12:30:00.000Z'],
    ['1714566600123', '2024-05-01T12:30:00.123Z'],
    ['-1714566600', '1915-09-02T11:30:00.000Z'],
    ['Wed, 01 May 2024 12:30:00 GMT', '2024-05-01T12:30:00.000Z'],
  ])('reads %s', (date, result) => {
    expect(datetime({ date, operation: 'parse' }).result).toBe(result);
  });

  it.each([
    '2024-01-01T25:00Z',
    '2024-01-01T24:01Z',
    '2024-01-01T10:60Z',
    '2024-01-01T10:00:60Z',
    '2024-00-10',
    '2024-01-00',
    '2024-01-01T10:00+15:00',
    'tomorrow',
  ])('refuses the date %s', (date) => {
    expect(datetime({ date, operation: 'parse' }).error).toBeTruthy();
  });

  it('writes a negative offset with minutes, and Z for none', () => {
    const format = (timezone?: string) =>
      datetime({ date: '2024-03-10T01:00:00Z', operation: 'format', timezone }).result;
    expect(format('-03:30')).toBe('2024-03-09T21:30:00-03:30');
    expect(format('+0545')).toBe('2024-03-10T06:45:00+05:45');
    expect(format('UTC')).toBe('2024-03-10T01:00:00Z');
    expect(format()).toBe('2024-03-10T01:00:00Z');
    expect(
      datetime({ date: '2024-03-10', operation: 'format', timezone: 'Europe/Paris' }).error
    ).toContain('Unsupported timezone');
  });

  it('formats every token occurrence and supports literals', () => {
    const out = datetime({
      date: '2024-03-10T10:05:07.089+04:00',
      operation: 'format',
      format: 'YYYY-MM-DD [at] HH:mm:ss.SSS Z (YYYY)',
      timezone: '+04:00',
    });
    expect(out.result).toBe('2024-03-10 at 10:05:07.089 +04:00 (2024)');
  });

  it('parses flexible ISO forms and rejects impossible dates', () => {
    expect(datetime({ date: '2024-05-01 12:30', operation: 'parse' }).result).toBe(
      '2024-05-01T12:30:00.000Z'
    );
    expect(datetime({ date: '2024-05-01T12:30:00.123456Z', operation: 'parse' }).result).toBe(
      '2024-05-01T12:30:00.123Z'
    );
    expect(datetime({ date: '0099-01-01', operation: 'parse' }).result).toBe(
      '0099-01-01T00:00:00.000Z'
    );
    expect(datetime({ date: '2023-02-29', operation: 'parse' }).error).toContain('Invalid day');
    expect(datetime({ date: '2024-13-01', operation: 'parse' }).error).toContain('Invalid month');
    expect(
      datetime({ date: '2024-01-01', operation: 'format', timezone: '+25:00' }).error
    ).toContain('out of range');
  });

  it('computes signed calendar differences', () => {
    const diffOf = (date: string, endDate: string, unit: string) =>
      datetime({ date, endDate, operation: 'diff', unit }).result;
    expect(diffOf('2024-01-31', '2024-02-28', 'months')).toBe(0);
    expect(diffOf('2024-01-31', '2024-02-29', 'months')).toBe(1);
    expect(diffOf('2024-01-31', '2024-03-31', 'months')).toBe(2);
    expect(diffOf('2024-03-31', '2024-01-31', 'months')).toBe(-2);
    expect(diffOf('2020-02-29', '2024-02-28', 'years')).toBe(3);
    expect(diffOf('2024-01-02T00:00:00Z', '2024-01-01T01:00:00Z', 'days')).toBe(0);
    const units = { days: 1, hours: 25, minutes: 1501, seconds: 90061, milliseconds: 90061500 };
    for (const [unit, expected] of Object.entries(units)) {
      expect(diffOf('2024-01-01T00:00:00Z', '2024-01-02T01:01:01.500Z', unit), unit).toBe(expected);
      expect(diffOf('2024-01-02T01:01:01.500Z', '2024-01-01T00:00:00Z', unit), unit).toBe(
        -expected
      );
    }
    expect(
      datetime({ date: '2024-01-01', endDate: '2024-01-02', operation: 'diff', unit: 'weeks' })
        .error
    ).toContain('Unknown unit');
  });
});

describe('diff plugin', () => {
  it('produces a standard unified diff with hunk headers', () => {
    const out = diff({ original: 'a\nb\nc\n', modified: 'a\nB\nc\n' });
    expect(out.diff).toBe('--- original\n+++ modified\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c');
    expect(out.additions).toBe(1);
    expect(out.deletions).toBe(1);
  });

  it('splits distant changes into separate hunks with correct ranges', () => {
    const original = Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join('\n');
    const modified = original.replace('line2', 'LINE2').replace('line18', 'LINE18');
    const lines = diff({ original, modified, context: 1 }).diff.split('\n');
    expect(lines.filter((l) => l.startsWith('@@'))).toEqual([
      '@@ -1,3 +1,3 @@',
      '@@ -17,3 +17,3 @@',
    ]);
  });

  it('handles insertions into empty text and identical inputs', () => {
    expect(diff({ original: '', modified: 'x' }).diff).toBe(
      '--- original\n+++ modified\n@@ -0,0 +1 @@\n+x'
    );
    expect(diff({ original: 'same', modified: 'same' })).toMatchObject({
      diff: '',
      additions: 0,
      deletions: 0,
    });
    expect(diff({ original: 'a', modified: 'b', context: -1 }).error).toContain('context');
  });
});

describe('slug plugin', () => {
  it.each([
    ['Hello, World!', 'hello-world'],
    ['hello/world', 'hello-world'],
    ["Don't stop", 'dont-stop'],
    ['Привет, Мир!', 'privet-mir'],
    ['Crème brûlée à la façon', 'creme-brulee-a-la-facon'],
    ['  --Spaces--  ', 'spaces'],
  ])('slugifies %s', (text, expected) => {
    expect(slug({ text }).slug).toBe(expected);
  });

  it('supports custom separators and maxLength', () => {
    expect(slug({ text: 'Hello Big World', separator: '_' }).slug).toBe('hello_big_world');
    expect(slug({ text: 'one two three four', maxLength: 12 }).slug).toBe('one-two');
    expect(slug({ text: 'a b', separator: '$$' }).slug).toBe('a$$b');
    expect(slug({ text: 'a b', separator: "$'" }).slug).toBe("a$'b");
    expect(slug({ text: 'x', maxLength: 0 }).error).toContain('maxLength');
  });
});

describe('validation plugin', () => {
  it.each([
    ['user@example.com', true],
    ['First.Last+tag@Example.COM', true],
    ['a..b@example.com', false],
    ['.a@example.com', false],
    ['a@-bad.com', false],
    ['a@example.com.', false],
    [`${'x'.repeat(65)}@example.com`, false],
    [`${'x'.repeat(64)}@example.com`, true],
    [`a@${'x'.repeat(64)}.com`, false],
    [`a@${'x.'.repeat(126)}com`, false],
    ['a@', false],
    ['@example.com', false],
    ['a b@example.com', false],
  ])('email %s -> %s', (value, valid) => {
    expect(validate({ value, type: 'email' }).valid).toBe(valid);
  });

  it('normalizes only the email domain case', () => {
    expect(validate({ value: 'John.Doe@Example.COM', type: 'email' }).normalized).toBe(
      'John.Doe@example.com'
    );
  });

  it.each([
    ['1.2.3.4', true],
    ['255.255.255.255', true],
    ['256.1.1.1', false],
    ['01.2.3.4', false],
    ['1.2.3', false],
  ])('ipv4 %s -> %s', (value, valid) => {
    expect(validate({ value, type: 'ipv4' }).valid).toBe(valid);
  });

  it.each([
    ['2001:DB8:0:0:0:0:0:1', '2001:db8::1'],
    ['::1', '::1'],
    ['::', '::'],
    ['fe80::0:0:1', 'fe80::1'],
    ['::ffff:192.168.0.1', '::ffff:192.168.0.1'],
    ['1:0:0:2:0:0:0:3', '1:0:0:2::3'],
  ])('ipv6 %s normalizes to %s', (value, normalized) => {
    expect(validate({ value, type: 'ipv6' })).toMatchObject({ valid: true, normalized });
  });

  it.each(['1::2::3', ':1', '1:2:3:4:5:6:7:8:9', 'gggg::1', '::ffff:999.0.0.1', 'fe80::1%eth0'])(
    'rejects invalid ipv6 %s',
    (value) => {
      expect(validate({ value, type: 'ipv6' }).valid).toBe(false);
    }
  );

  it.each([
    ['https://example.com/path?q=1#frag', true, 'https://example.com/path?q=1#frag'],
    ['HTTP://User:pw@EXAMPLE.com:8080/x', true, 'http://User:pw@example.com:8080/x'],
    ['http://[2001:db8::1]:443/', true, 'http://[2001:db8::1]:443/'],
    ['example.com', true, 'https://example.com'],
    ['http://[garbage]/', false, undefined],
    ['javascript:alert(1)', false, undefined],
    ['http://exa mple.com', false, undefined],
    ['http://host:99999', false, undefined],
    ['http://host:65535/', true, 'http://host:65535/'],
    ['http://host:8a', false, undefined],
    ['http://[::1', false, undefined],
    ['http://[::1]8080', false, undefined],
    ['http://good.com@-bad.com/', false, undefined],
    ['http://-a.com', false, undefined],
    ['http://127.0.0.1:80/', true, 'http://127.0.0.1:80/'],
    ['http://10.1', true, 'http://10.1'],
    ['http://4294967295', true, 'http://4294967295'],
    ['http://4294967296', false, undefined],
    ['http://999.1.1.1', false, undefined],
    ['http://1.1.256', true, 'http://1.1.256'],
    ['http://1.1.1.256', false, undefined],
    ['http://1.2.3.4.5', false, undefined],
    ['http://a.1', false, undefined],
    ['http://1a.com', true, 'http://1a.com'],
    ['http://', false, undefined],
  ])('url %s', (value, valid, normalized) => {
    const out = validate({ value, type: 'url' });
    expect(out.valid).toBe(valid);
    expect(out.normalized).toBe(normalized);
  });
});

describe('uuid validation', () => {
  it.each([
    [' 123E4567-E89B-12D3-A456-426614174000 ', '123e4567-e89b-12d3-a456-426614174000'],
    ['123e4567-e89b-12d3-a456-42661417400', undefined],
    ['123e4567e89b12d3a456426614174000', undefined],
    ['g23e4567-e89b-12d3-a456-426614174000', undefined],
  ])('%s', (value, normalized) => {
    const out = validate({ value, type: 'uuid' });
    expect(out.valid).toBe(normalized !== undefined);
    expect(out.normalized).toBe(normalized);
  });

  it('refuses a value that is no string and an unknown type', () => {
    expect(validate({ value: 5, type: 'uuid' })).toMatchObject({
      valid: false,
      error: 'value must be a string',
    });
    expect(validate({ value: 'x', type: 'phone' }).error).toContain('Unknown validation type');
  });
});

describe('textcase plugin', () => {
  it.each([
    ['camel', 'parseHttpResponse'],
    ['pascal', 'ParseHttpResponse'],
    ['snake', 'parse_http_response'],
    ['kebab', 'parse-http-response'],
    ['constant', 'PARSE_HTTP_RESPONSE'],
    ['title', 'Parse Http Response'],
    ['sentence', 'Parse http response'],
  ])('writes %s case', (to, result) => {
    expect(textcase({ text: 'parseHTTPResponse', to })).toEqual({
      result,
      words: ['parse', 'http', 'response'],
    });
    expect(textcase({ text: '  --__../  ', to })).toEqual({ result: '', words: [] });
  });

  it.each([
    ['XMLHttpRequest', ['xml', 'http', 'request']],
    ['getJSONFromURL', ['get', 'json', 'from', 'url']],
    ['version2Beta', ['version', '2', 'beta']],
    ['8utf', ['8', 'utf']],
    ['step123to456', ['step', '123', 'to', '456']],
    ['\t--hello world_foo.bar///baz\n', ['hello', 'world', 'foo', 'bar', 'baz']],
    ['naïveUser', ['naïve', 'user']],
    ['приветМир', ['привет', 'мир']],
    ['Cafe\u0301Bar', ['caf\u00e9', 'bar']],
    ['हिन्दी भाषा', ['हिन्दी', 'भाषा']],
  ])('splits %j into words', (text, words) => {
    expect(textcase({ text, to: 'snake' })).toEqual({ result: words.join('_'), words });
  });

  it.each([
    [{ text: 'hello', to: 'screaming_snake' }, 'Invalid target case'],
    [{ text: 12345, to: 'camel' }, 'text must be a string'],
    [{}, 'text must be a string'],
    ['not-json-object', ''],
  ])('refuses %j', (input, message) => {
    const res = runPlugin<{ error?: string }>('textcase', 'textcase', input);
    expect(res.code).toBe(1);
    expect(res.output.error).toContain(message);
  });
});
