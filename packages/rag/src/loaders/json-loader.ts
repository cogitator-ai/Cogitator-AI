import { resolve } from 'node:path';
import type { DocumentLoader, RAGDocument } from '@cogitator-ai/types';
import { readText } from './decode.js';
import { documentId } from './document-id.js';

const CONTENT_FIELDS = ['content', 'text', 'body'];

export interface JSONLoaderOptions {
  contentField?: string;
  metadataFields?: string[];
}

export class JSONLoader implements DocumentLoader {
  readonly supportedTypes = ['json'];
  protected readonly contentField?: string;
  protected readonly metadataFields?: string[];

  constructor(options?: JSONLoaderOptions) {
    this.contentField = options?.contentField;
    this.metadataFields = options?.metadataFields;
  }

  async load(source: string): Promise<RAGDocument[]> {
    const filePath = resolve(source);
    const raw = await readText(filePath);

    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`JSONLoader: failed to parse "${filePath}": ${message}`, { cause: err });
    }

    const items = Array.isArray(data) ? data : [data];
    return items.map((item, index) => this.itemToDocument(item, filePath, index));
  }

  protected itemToDocument(item: unknown, source: string, index: number): RAGDocument {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return {
        id: documentId(source, `item-${index}`),
        content: Array.isArray(item) ? this.valueToString(item) : String(item),
        source,
        sourceType: 'json',
      };
    }
    const obj = item as Record<string, unknown>;
    const content = this.extractContent(obj);
    const metadata = this.extractMetadata(obj);

    return {
      id: documentId(source, `item-${index}`),
      content,
      source,
      sourceType: 'json',
      ...(metadata && Object.keys(metadata).length > 0 && { metadata }),
    };
  }

  protected extractContent(obj: Record<string, unknown>): string {
    if (this.contentField && this.contentField in obj) {
      return this.valueToString(obj[this.contentField]);
    }

    for (const field of CONTENT_FIELDS) {
      if (field in obj) {
        return this.valueToString(obj[field]);
      }
    }

    return JSON.stringify(obj, null, 2);
  }

  protected valueToString(value: unknown): string {
    if (typeof value === 'string') return value;
    return JSON.stringify(value, null, 2);
  }

  protected extractMetadata(obj: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!this.metadataFields) return undefined;

    const metadata: Record<string, unknown> = {};
    for (const field of this.metadataFields) {
      if (field in obj) {
        metadata[field] = obj[field];
      }
    }
    return metadata;
  }
}
