import { chunkId } from './chunk-id.js';
import { trimSpan, windows, type Span } from './spans.js';
import type { AsyncChunker, DocumentChunk, EmbeddingService } from '@cogitator-ai/types';

export interface SemanticChunkerOptions {
  embeddingService: EmbeddingService;
  breakpointThreshold?: number;
  minChunkSize?: number;
  maxChunkSize?: number;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(
      `Embedding dimension mismatch: ${a.length} vs ${b.length}. ` +
        'Ensure all embeddings come from the same model.'
    );
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

const SENTENCE_SPLIT_RE = /(?<=[.?!])\s+|\n\s*\n/g;

function splitSentences(text: string): Span[] {
  const sentences: Span[] = [];
  let start = 0;
  for (const gap of [...text.matchAll(SENTENCE_SPLIT_RE), undefined]) {
    const sentence = trimSpan(text, { start, end: gap ? gap.index : text.length });
    if (sentence) sentences.push(sentence);
    if (gap) start = gap.index + gap[0].length;
  }
  return sentences;
}

function lengthOf(group: Span[]): number {
  return group.at(-1)!.end - group[0]!.start;
}

export class SemanticChunker implements AsyncChunker {
  private readonly embeddingService: EmbeddingService;
  private readonly breakpointThreshold: number;
  private readonly minChunkSize: number;
  private readonly maxChunkSize: number;

  constructor(options: SemanticChunkerOptions) {
    if (
      options.breakpointThreshold !== undefined &&
      (options.breakpointThreshold < 0 || options.breakpointThreshold > 1)
    ) {
      throw new Error('breakpointThreshold must be between 0 and 1');
    }

    const maxChunkSize = options.maxChunkSize ?? 2000;
    const minChunkSize = options.minChunkSize ?? Math.min(100, maxChunkSize);

    if (minChunkSize > maxChunkSize) {
      throw new Error('minChunkSize must not exceed maxChunkSize');
    }

    this.embeddingService = options.embeddingService;
    this.breakpointThreshold = options.breakpointThreshold ?? 0.5;
    this.minChunkSize = minChunkSize;
    this.maxChunkSize = maxChunkSize;
  }

  get fingerprint(): string {
    return JSON.stringify([
      'semantic',
      2,
      this.breakpointThreshold,
      this.minChunkSize,
      this.maxChunkSize,
      this.embeddingService.model,
      this.embeddingService.dimensions,
    ]);
  }

  async chunk(text: string, documentId: string): Promise<DocumentChunk[]> {
    const sentences = splitSentences(text);
    if (sentences.length === 0) return [];

    if (sentences.length === 1) {
      return this.buildChunks([sentences], text, documentId);
    }

    const embeddings = await this.embeddingService.embedBatch(
      sentences.map(({ start, end }) => text.slice(start, end))
    );
    if (embeddings.length !== sentences.length) {
      throw new Error(
        `Embedding count mismatch: got ${embeddings.length} vectors for ${sentences.length} sentences`
      );
    }

    const similarities: number[] = [];
    for (let i = 0; i < embeddings.length - 1; i++) {
      similarities.push(cosineSimilarity(embeddings[i], embeddings[i + 1]));
    }

    const groups: Span[][] = [];
    let currentGroup = [sentences[0]];

    for (let i = 0; i < similarities.length; i++) {
      if (similarities[i] < this.breakpointThreshold) {
        groups.push(currentGroup);
        currentGroup = [sentences[i + 1]];
      } else {
        currentGroup.push(sentences[i + 1]);
      }
    }
    groups.push(currentGroup);

    const merged = this.mergeSmallGroups(groups);
    return this.buildChunks(merged, text, documentId);
  }

  private mergeSmallGroups(groups: Span[][]): Span[][] {
    const result: Span[][] = [];
    let current = groups[0]!;

    for (const group of groups.slice(1)) {
      const combined = [...current, ...group];
      if (lengthOf(current) < this.minChunkSize && lengthOf(combined) <= this.maxChunkSize) {
        current = combined;
      } else {
        result.push(current);
        current = group;
      }
    }

    const last = result.at(-1);
    if (
      last &&
      lengthOf(current) < this.minChunkSize &&
      lengthOf([...last, ...current]) <= this.maxChunkSize
    ) {
      result[result.length - 1] = [...last, ...current];
    } else {
      result.push(current);
    }
    return result;
  }

  private buildChunks(groups: Span[][], text: string, documentId: string): DocumentChunk[] {
    return groups
      .flatMap((group) => this.fitGroup(group, text))
      .map(({ start, end }, order) => ({
        id: chunkId(documentId, order),
        documentId,
        content: text.slice(start, end),
        startOffset: start,
        endOffset: end,
        order,
      }));
  }

  private fitGroup(sentences: Span[], text: string): Span[] {
    const spans: Span[] = [];
    let current: Span | undefined;

    for (const sentence of sentences) {
      if (current && sentence.end - current.start <= this.maxChunkSize) {
        current = { start: current.start, end: sentence.end };
        continue;
      }
      if (current) spans.push(current);
      current = undefined;
      if (sentence.end - sentence.start > this.maxChunkSize) {
        spans.push(...windows(text, sentence, this.maxChunkSize, 0));
      } else {
        current = sentence;
      }
    }

    if (current) spans.push(current);
    return spans;
  }
}
