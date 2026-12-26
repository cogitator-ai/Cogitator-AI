import { describe, it, expect } from 'vitest';
import { adaptMarkdown } from '../formatters/markdown';
import { markdownToPlainText } from '../formatters/plain-text';

describe('adaptMarkdown', () => {
  it.each([
    ['telegram', '# Title\n### Sub **bold** ##', '*Title*\n*Sub bold*'],
    ['telegram', 'a **b** __c__ ~~d~~', 'a *b* _c_ d'],
    ['telegram', '* one\n  + two\n- three', '• one\n  • two\n- three'],
    [
      'telegram',
      '`**x**` and\n```\n# not a heading\n* x\n```',
      '`**x**` and\n```\n# not a heading\n* x\n```',
    ],
    ['slack', '# Title\n**bold** __strong__ ~~gone~~', '*Title*\n*bold* *strong* ~gone~'],
    ['slack', '* one', '• one'],
    ['slack', '[site](https://a.io)', '<https://a.io|site>'],
    ['slack', 'a < b & c > d, `x<y>`', 'a &lt; b &amp; c &gt; d, `x&lt;y&gt;`'],
    ['slack', 'ping <!channel>', 'ping &lt;!channel&gt;'],
    [
      'whatsapp',
      '## Summary\n**one** __two__ ~~three~~ *it*',
      '*Summary*\n*one* *two* ~three~ *it*',
    ],
    ['whatsapp', 'see [docs](https://example.com)', 'see docs (https://example.com)'],
    ['whatsapp', '**use `x` now** in `**y**`5', '*use `x` now* in `**y**`5'],
    ['whatsapp', '```ts\n**x**\n```', '```ts\n**x**\n```'],
    ['discord', '# Title\n**bold**', '# Title\n**bold**'],
    ['webchat', '# Title\n**bold**', '# Title\n**bold**'],
    ['bluesky', '**hi**', 'hi'],
    ['threads', '**hi**', 'hi'],
  ])('for %s turns %j into %j', (channelType, markdown, expected) => {
    expect(adaptMarkdown(markdown, channelType)).toBe(expected);
  });
});

describe('markdownToPlainText', () => {
  it.each([
    [
      'headings, emphasis and code marks',
      '# Title #\n\n**Bold**, *italic*, _under_, ~~gone~~ and `code`',
      'Title\n\nBold, italic, under, gone and code',
    ],
    [
      'code blocks, keeping their content',
      'Run:\n\n```bash\npnpm add **x**\n```\n\nDone',
      'Run:\n\npnpm add **x**\n\nDone',
    ],
    [
      'links and images, showing their URL',
      'See [the story](https://e.com/a) or [https://e.com](https://e.com) ![chart](https://e.com/c.png) ![](https://e.com/d.png)',
      'See the story (https://e.com/a) or https://e.com chart: https://e.com/c.png https://e.com/d.png',
    ],
    [
      'lists, quotes and rules',
      '- one\n* two\n  + nested\n> quoted\n\n---\n\nend',
      '• one\n• two\n  • nested\nquoted\n\nend',
    ],
    [
      'nothing in snake_case and arithmetic',
      'use snake_case_name and 2 * 3 * 4',
      'use snake_case_name and 2 * 3 * 4',
    ],
  ])('rewrites %s', (_name, markdown, expected) => {
    expect(markdownToPlainText(markdown)).toBe(expected);
  });
});
