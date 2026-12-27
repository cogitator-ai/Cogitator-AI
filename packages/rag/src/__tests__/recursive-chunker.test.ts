import { describe, it, expect } from 'vitest';
import { RecursiveChunker, type RecursiveChunkerOptions } from '../chunkers/recursive-chunker';

function split(text: string, options: Partial<RecursiveChunkerOptions>) {
  const chunker = new RecursiveChunker({ chunkSize: 100, chunkOverlap: 0, ...options });
  return chunker.chunk(text, 'doc-1');
}

const contents = (text: string, options: Partial<RecursiveChunkerOptions>) =>
  split(text, options).map((chunk) => chunk.content);

describe('RecursiveChunker', () => {
  it('splits by paragraphs first, numbering the chunks', () => {
    const chunks = split('Paragraph one.\n\nParagraph two.\n\nParagraph three.', { chunkSize: 20 });

    expect(chunks).toEqual([
      {
        id: 'doc-1:0',
        documentId: 'doc-1',
        content: 'Paragraph one.',
        startOffset: 0,
        endOffset: 14,
        order: 0,
      },
      {
        id: 'doc-1:1',
        documentId: 'doc-1',
        content: 'Paragraph two.',
        startOffset: 16,
        endOffset: 30,
        order: 1,
      },
      {
        id: 'doc-1:2',
        documentId: 'doc-1',
        content: 'Paragraph three.',
        startOffset: 32,
        endOffset: 48,
        order: 2,
      },
    ]);
  });

  it('keeps paragraphs that fit together in one chunk, up to exactly chunkSize', () => {
    const text = 'Short.\n\nAlso short.\n\nTiny.';
    expect(contents(text, { chunkSize: text.length })).toEqual([text]);
    expect(contents(text, { chunkSize: text.length - 1 })).toEqual([
      'Short.\n\nAlso short.',
      'Tiny.',
    ]);
  });

  it('goes down to words, filling each chunk with as many as fit', () => {
    expect(contents('alpha beta gamma delta epsilon', { chunkSize: 11 })).toEqual([
      'alpha beta',
      'gamma delta',
      'epsilon',
    ]);
    expect(contents('alpha beta gamma\n\ndelta', { chunkSize: 11 })).toEqual([
      'alpha beta',
      'gamma',
      'delta',
    ]);
  });

  it('cuts a word longer than a chunk and joins its end with the next words', () => {
    expect(contents('ab abcdefghijkl cd', { chunkSize: 5 })).toEqual([
      'ab',
      'abcde',
      'fghij',
      'kl cd',
    ]);
  });

  it('repeats the whole words, sentences and paragraphs that fit in chunkOverlap', () => {
    expect(contents('one two three four five', { chunkSize: 13, chunkOverlap: 6 })).toEqual([
      'one two three',
      'three four',
      'four five',
    ]);
    expect(contents('One. Two. Three. Four.', { chunkSize: 16, chunkOverlap: 7 })).toEqual([
      'One. Two. Three.',
      'Three. Four.',
    ]);
    expect(contents('One.\n\nTwo.\n\nThree.', { chunkSize: 13, chunkOverlap: 5 })).toEqual([
      'One.\n\nTwo.',
      'Two.\n\nThree.',
    ]);
  });

  it('repeats nothing when the last sentence is longer than chunkOverlap', () => {
    expect(contents('One two. Three four. Five.', { chunkSize: 20, chunkOverlap: 5 })).toEqual([
      'One two. Three four.',
      'Five.',
    ]);
  });

  it('repeats characters in a text without separators', () => {
    expect(contents('吾輩は猫である名前はまだ無い', { chunkSize: 6, chunkOverlap: 2 })).toEqual([
      '吾輩は猫であ',
      'である名前は',
      '前はまだ無い',
    ]);
  });

  it('splits on custom separators only, then by characters', () => {
    expect(contents('one two---three---four', { chunkSize: 10, separators: ['---'] })).toEqual([
      'one two---',
      'three---',
      'four',
    ]);
    expect(contents('one two three', { chunkSize: 9, separators: ['---'] })).toEqual([
      'one two t',
      'hree',
    ]);
    expect(contents('abc---def', { chunkSize: 5, separators: ['---'] })).toEqual(['abc--', '-def']);
  });

  it.each(['', '  \n\n \t'])('returns no chunks for %j', (text) => {
    expect(split(text, { chunkSize: 2 })).toEqual([]);
  });
});
