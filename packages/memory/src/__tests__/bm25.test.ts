import { describe, it, expect } from 'vitest';
import { BM25Index, type BM25Config } from '../search/bm25';
import { tokenize } from '../search/tokenizer';

describe('tokenize', () => {
  it.each([
    ['lowercases and drops stop words', 'The Cat is on the Mat', {}, ['cat', 'mat']],
    ['splits on punctuation', "hello, world! foo-bar's", {}, ['hello', 'world', 'foo', 'bar']],
    ['keeps letters of any script', 'café мир 机器学习', {}, ['café', 'мир', '机器学习']],
    [
      'keeps vowel signs in words',
      'हिन्दी में खोज தமிழ் மொழி',
      {},
      ['हिन्दी', 'में', 'खोज', 'தமிழ்', 'மொழி'],
    ],
    ['normalizes decomposed accents', 'cafe\u0301 café', {}, ['café', 'café']],
    ['drops emoji variation selectors', '⚠️Deploy', {}, ['deploy']],
    ['keeps case on request', 'Hello World', { lowercase: false }, ['Hello', 'World']],
    ['keeps stop words on request', 'the cat', { removeStopwords: false }, ['the', 'cat']],
    ['drops tokens of one character', 'x am big', { removeStopwords: false }, ['am', 'big']],
    ['takes a minimum length', 'hi there everyone', { minLength: 6 }, ['everyone']],
    ['returns nothing for blank text', '  \t\n ', { minLength: 0 }, []],
  ])('%s', (_name, text, config, expected) => {
    expect(tokenize(text, config)).toEqual(expected);
  });
});

describe('BM25Index', () => {
  const docs = [
    { id: 'short', content: 'alpha beta' },
    { id: 'long', content: 'alpha alpha gamma delta' },
    { id: 'other', content: 'epsilon zeta' },
  ];

  function indexOf(entries = docs, config?: BM25Config) {
    const index = new BM25Index(config);
    index.addDocuments(entries);
    return index;
  }

  it.each<[string, BM25Config, number, number]>([
    ['by default', {}, 0.578466, 0.529582],
    ['without term frequency at k1 = 0', { k1: 0 }, 0.470004, 0.470004],
    ['without length normalization at b = 0', { b: 0 }, 0.671434, 0.470004],
  ])('scores by the BM25 formula %s', (_name, config, long, short) => {
    const scores = new Map(
      indexOf(docs, config)
        .search('alpha')
        .map((r) => [r.id, r.score])
    );

    expect(scores.size).toBe(2);
    expect(scores.get('long')).toBeCloseTo(long, 5);
    expect(scores.get('short')).toBeCloseTo(short, 5);
  });

  it('returns the best matches first, with their content, up to the limit', () => {
    const index = indexOf();

    expect(index.search('alpha beta').map((r) => r.id)).toEqual(['short', 'long']);
    expect(index.search('alpha beta', 1)).toEqual([
      { id: 'short', content: 'alpha beta', score: expect.any(Number) },
    ]);
  });

  it('does not count a repeated query word twice', () => {
    const index = indexOf();

    expect(index.search('alpha alpha alpha')).toEqual(index.search('alpha'));
  });

  it('finds documents containing words with vowel signs', () => {
    const index = indexOf([{ id: 'hindi', content: 'हिन्दी में खोज' }]);
    expect(index.search('हिन्दी').map((r) => r.id)).toEqual(['hindi']);
  });

  it.each(['quantum', '', 'the is on'])('finds nothing for %j', (query) => {
    expect(indexOf().search(query)).toEqual([]);
  });

  it('scores after a removal as if the document had never been there', () => {
    const index = indexOf([...docs, { id: 'gone', content: 'alpha one two three four five six' }]);

    expect(index.removeDocument('gone')).toBe(true);
    expect(index.removeDocument('gone')).toBe(false);

    expect(index.size).toBe(3);
    expect(index.getDocument('gone')).toBeUndefined();
    expect(index.search('alpha three')).toEqual(indexOf().search('alpha three'));
  });

  it('replaces a document added again under its id', () => {
    const index = indexOf([{ id: 'short', content: 'alpha obsolete words of the old text' }]);
    index.addDocuments(docs);

    expect(index.size).toBe(3);
    expect(index.search('obsolete')).toEqual([]);
    expect(index.search('alpha')).toEqual(indexOf().search('alpha'));
    expect(index.getDocument('short')).toEqual(docs[0]);
  });

  it('starts over after a clear', () => {
    const index = indexOf();
    index.clear();
    expect(index.size).toBe(0);
    expect(index.search('alpha')).toEqual([]);

    index.addDocuments(docs);
    expect(index.search('alpha')).toEqual(indexOf().search('alpha'));
  });
});
