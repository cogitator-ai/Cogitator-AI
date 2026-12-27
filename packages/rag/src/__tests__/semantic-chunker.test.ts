import { describe, it, expect } from 'vitest';
import type { EmbeddingService } from '@cogitator-ai/types';
import { SemanticChunker, type SemanticChunkerOptions } from '../chunkers/semantic-chunker';

/** Sentences about cats and about space point in unrelated directions, whatever their length */
function topicOf(sentence: string): number[] {
  if (/cat/i.test(sentence)) return [sentence.length, 0];
  if (/space|star/i.test(sentence)) return [0, sentence.length];
  return [3, 4];
}

function setup(options: Partial<SemanticChunkerOptions> = {}, vectorOf = topicOf) {
  const embedded: string[][] = [];
  const embeddingService: EmbeddingService = {
    dimensions: 2,
    model: 'topics',
    embed: async (text) => vectorOf(text),
    embedBatch: async (texts) => {
      embedded.push(texts);
      return texts.map(vectorOf);
    },
  };
  const chunker = new SemanticChunker({ embeddingService, minChunkSize: 1, ...options });
  const contents = async (text: string) =>
    (await chunker.chunk(text, 'doc-1')).map((chunk) => chunk.content);
  return { chunker, contents, embedded };
}

describe('SemanticChunker', () => {
  it('starts a chunk where the topic changes and points it into the text', async () => {
    const text = '  Cats sleep. My cat purrs loudly!\nSpace is vast.  Stars shine.\n';

    const chunks = await setup().chunker.chunk(text, 'doc-1');

    expect(chunks).toEqual([
      {
        id: 'doc-1:0',
        documentId: 'doc-1',
        content: 'Cats sleep. My cat purrs loudly!',
        startOffset: 2,
        endOffset: 34,
        order: 0,
      },
      {
        id: 'doc-1:1',
        documentId: 'doc-1',
        content: 'Space is vast.  Stars shine.',
        startOffset: 35,
        endOffset: 63,
        order: 1,
      },
    ]);
  });

  it('keeps sentences together from the breakpoint threshold up', async () => {
    const text = 'Cats sleep. Tea is hot.';

    expect(await setup({ breakpointThreshold: 0.6 }).contents(text)).toEqual([text]);
    expect(await setup({ breakpointThreshold: 0.61 }).contents(text)).toEqual([
      'Cats sleep.',
      'Tea is hot.',
    ]);
    expect(await setup({ breakpointThreshold: 0 }).contents('Cats. Stars.')).toEqual([
      'Cats. Stars.',
    ]);
    expect(await setup({ breakpointThreshold: 1 }).contents('Cats. Cat naps.')).toEqual([
      'Cats. Cat naps.',
    ]);
  });

  it('takes a sentence without any embedding signal as unrelated', async () => {
    const { contents } = setup({}, () => [0, 0]);
    expect(await contents('One. Two.')).toEqual(['One.', 'Two.']);
  });

  it('joins a group shorter than minChunkSize with a neighbour, up to maxChunkSize', async () => {
    const text = 'Cat. Space is vast and dark. cat!';

    expect(await setup({ minChunkSize: 5 }).contents(text)).toEqual([text]);
    expect(await setup({ minChunkSize: 100 }).contents(text)).toEqual([text]);
    expect(await setup({ minChunkSize: 4 }).contents(text)).toEqual([
      'Cat.',
      'Space is vast and dark.',
      'cat!',
    ]);
    expect(await setup({ minChunkSize: 5, maxChunkSize: 28 }).contents(text)).toEqual([
      'Cat. Space is vast and dark.',
      'cat!',
    ]);
    expect(await setup({ minChunkSize: 5, maxChunkSize: 27 }).contents(text)).toEqual([
      'Cat.',
      'Space is vast and dark.',
      'cat!',
    ]);
  });

  it('splits a long group at sentence ends and a long sentence by characters', async () => {
    const text = 'Cat one. Cat two. Cat three is a very long story. Cat four. Cat five. Space.';

    const chunks = await setup({ maxChunkSize: 20 }).chunker.chunk(text, 'doc-1');

    expect(chunks.map((chunk) => chunk.content)).toEqual([
      'Cat one. Cat two.',
      'Cat three is a very ',
      'long story.',
      'Cat four. Cat five.',
      'Space.',
    ]);
    expect(chunks.map((chunk) => chunk.order)).toEqual([0, 1, 2, 3, 4]);
    expect(chunks.map((chunk) => chunk.id)).toEqual(chunks.map((_, i) => `doc-1:${i}`));
    for (const chunk of chunks) {
      expect(text.slice(chunk.startOffset, chunk.endOffset)).toBe(chunk.content);
    }
  });

  it('keeps what stands between two equal sentences', async () => {
    const { contents } = setup({}, () => [1, 0]);
    expect(await contents('Yes. The fee is 5%. Yes.')).toEqual(['Yes. The fee is 5%. Yes.']);
  });

  it('counts the white space between sentences against maxChunkSize', async () => {
    const { contents } = setup({ maxChunkSize: 12 }, () => [1, 0]);
    expect(await contents('Cat a.     Cat b. Cat c.')).toEqual(['Cat a.', 'Cat b.', 'Cat c.']);
  });

  it('embeds nothing for a text without two sentences to compare', async () => {
    const { contents, embedded } = setup();

    expect(await contents('')).toEqual([]);
    expect(await contents(' \n\n ')).toEqual([]);
    expect(await contents('Just one sentence.')).toEqual(['Just one sentence.']);
    expect(embedded).toEqual([]);
  });

  it('refuses embeddings of different sizes', async () => {
    const { contents } = setup({}, (text) => (text === 'One.' ? [1, 0] : [1, 0, 0]));
    await expect(contents('One. Two.')).rejects.toThrow('Embedding dimension mismatch: 2 vs 3');
  });

  it.each([
    [{ breakpointThreshold: -0.1 }, 'breakpointThreshold must be between 0 and 1'],
    [{ breakpointThreshold: 1.1 }, 'breakpointThreshold must be between 0 and 1'],
    [{ minChunkSize: 11, maxChunkSize: 10 }, 'minChunkSize must not exceed maxChunkSize'],
  ])('refuses %j', (options, message) => {
    expect(() => setup(options)).toThrow(message);
  });
});
