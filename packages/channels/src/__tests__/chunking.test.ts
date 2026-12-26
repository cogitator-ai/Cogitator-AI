import { describe, it, expect } from 'vitest';
import { chunkDiscordText } from '../formatters/discord-chunker';
import { chunkMessage, getPlatformLimit } from '../formatters/markdown';

const FENCE_LINE = /^(```|~~~)/;

function fencesOf(chunk: string): number {
  return chunk.split('\n').filter((line) => FENCE_LINE.test(line)).length;
}

/** The lines of all chunks without the fence lines, which a split repeats */
function contentLines(chunks: string[]): string[] {
  return chunks
    .join('\n')
    .split('\n')
    .filter((line) => !FENCE_LINE.test(line));
}

describe('chunkMessage', () => {
  it.each([
    ['nothing to split', 'Hello', 100, ['Hello']],
    ['a text exactly as long as the limit', 'Hello', 5, ['Hello']],
    ['paragraphs first', 'one two\nthree\n\nfour five', 20, ['one two\nthree', 'four five']],
    ['then lines', 'one two\nthree four', 12, ['one two', 'three four']],
    ['then words', 'one two three', 8, ['one two', 'three']],
    ['a word only when it must', 'abcdefgh', 3, ['abc', 'def', 'gh']],
    ['never an emoji', '😀😀😀', 3, ['😀', '😀', '😀']],
    [
      'indentation of the next line kept',
      'first line here\n    code',
      17,
      ['first line here', '    code'],
    ],
    ['a limit below one', 'abc', 0, ['a', 'b', 'c']],
  ])('splits %s', (_name, text, limit, expected) => {
    expect(chunkMessage(text, limit)).toEqual(expected);
  });

  it('closes a code block at the end of a message and opens it again in the next', () => {
    const code = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    const text = ['Intro', '```ts', ...code, '```', 'Outro'].join('\n');
    const chunks = chunkMessage(text, 60);

    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(60);
      expect(fencesOf(chunk) % 2).toBe(0);
    }
    expect(chunks[1]).toMatch(/^```ts\nline \d+\n/);
    expect(contentLines(chunks)).toEqual(['Intro', ...code, 'Outro']);
  });

  it('splits a code line longer than the limit without losing any of it', () => {
    const chunks = chunkMessage(`\`\`\`\n${'x'.repeat(100)}\n\`\`\``, 30);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(30);
    expect(contentLines(chunks).join('')).toBe('x'.repeat(100));
  });

  it('splits at the limit each platform has', () => {
    expect(['telegram', 'discord', 'slack', 'whatsapp', 'github'].map(getPlatformLimit)).toEqual([
      4096, 2000, 40000, 65536, 65536,
    ]);
    expect(['webchat', 'bluesky', 'threads', 'email'].map(getPlatformLimit)).toEqual(
      Array(4).fill(Infinity)
    );
    expect(getPlatformLimit('a channel of an application')).toBe(4096);
  });
});

describe('chunkDiscordText', () => {
  it('leaves a text that fits as it is, and sends nothing for none', () => {
    const fits = ['~~~', 'some text', '```', 'inner', '```', '~~~'].join('\n');
    expect(chunkDiscordText(fits)).toEqual([fits]);
    expect(chunkDiscordText('')).toEqual([]);
  });

  it('keeps within 2000 characters and 17 lines without losing a word', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `${i} ${'word '.repeat(i % 60)}end`);
    const chunks = chunkDiscordText(lines.join('\n'));
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2000);
      expect(chunk.split('\n').length).toBeLessThanOrEqual(17);
    }
    expect(chunks.join('').replace(/\s/g, '')).toBe(lines.join('').replace(/\s/g, ''));
  });

  it('splits a long line between words, and a word only when it must', () => {
    expect(chunkDiscordText('one two three', { maxChars: 8 })).toEqual(['one two', ' three']);
    expect(chunkDiscordText('abcdefgh', { maxChars: 3 })).toEqual(['abc', 'def', 'gh']);
  });

  it.each([
    ['```js', '```'],
    ['~~~', '~~~'],
    ['  ````md', '  ````'],
  ])('closes a %s block at the end of a message and opens it again in the next', (open, close) => {
    const code = Array.from({ length: 40 }, (_, i) => `const x${i} = 1;`);
    const text = ['Intro', open, ...code, close, 'Outro'].join('\n');
    const chunks = chunkDiscordText(text);

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) expect(chunk.split('\n').length).toBeLessThanOrEqual(17);
    for (const chunk of chunks.slice(1, -1)) {
      expect(chunk.startsWith(`${open}\n`)).toBe(true);
      expect(chunk.endsWith(`\n${close}`)).toBe(true);
    }
    const kept = chunks
      .join('\n')
      .split('\n')
      .filter((line) => line !== open && line !== close);
    expect(kept).toEqual(['Intro', ...code, 'Outro']);
  });

  it('splits a long line of code at the limit, keeping every character of it', () => {
    const code = `const  list = [${Array.from({ length: 60 }, (_, i) => `  ${i},`).join('')}];`;
    const chunks = chunkDiscordText(`\`\`\`js\n${code}\n\`\`\``, { maxChars: 100 });
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(100);
    expect(chunks.join('').replace(/```(js)?|\n/g, '')).toBe(code);
  });

  it('moves a line that does not fit to the next message whole, in a code block too', () => {
    const code = Array.from({ length: 40 }, (_, i) => `const x${i} = ${i};`);
    const chunks = chunkDiscordText(['```js', ...code, '```'].join('\n'), { maxChars: 200 });
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(200);
    expect(contentLines(chunks)).toEqual(code);

    expect(chunkDiscordText('aaaa bbbb\ncccccc', { maxChars: 12 })).toEqual([
      'aaaa bbbb',
      'cccccc',
    ]);
    const word = 'c'.repeat(20);
    expect(chunkDiscordText(`aaaa bbbb\n${word}`, { maxChars: 12 })).toEqual([
      'aaaa bbbb',
      'c'.repeat(12),
      'c'.repeat(8),
    ]);
  });

  it('never cuts an emoji in half', () => {
    expect(chunkDiscordText('😀'.repeat(5), { maxChars: 5 })).toEqual(['😀😀', '😀😀', '😀']);
    const fenced = chunkDiscordText(`\`\`\`\n${'😀'.repeat(20)}\n\`\`\``, { maxChars: 21 });
    expect(contentLines(fenced).join('')).toBe('😀'.repeat(20));
    for (const line of contentLines(fenced)) expect(line).not.toMatch(/\p{Surrogate}/u);
  });

  it('does not take a shorter or another fence inside a block for its end', () => {
    const block = ['````', '```', '~~~~~', 'inside', '````', 'after'];
    expect(chunkDiscordText(block.join('\n'), { maxLines: 5 })).toEqual([
      '````\n```\n~~~~~\ninside\n````',
      'after',
    ]);
  });

  it('keeps reasoning in italics in every message, and leaves other text alone', () => {
    const lines = Array.from({ length: 6 }, (_, i) => `step ${i}`).join('\n');
    expect(chunkDiscordText(`Reasoning:\n_${lines}_`, { maxLines: 3 })).toEqual([
      'Reasoning:\n_step 0\nstep 1_',
      '_step 2\nstep 3\nstep 4_',
      '_step 5_',
    ]);
    expect(chunkDiscordText(lines, { maxLines: 3 })).toEqual([
      'step 0\nstep 1\nstep 2',
      'step 3\nstep 4\nstep 5',
    ]);
  });
});
