import { readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { RAGPipeline } from './rag-pipeline.js';

export interface RAGTool<TParams = unknown> {
  name: string;
  description: string;
  parameters: z.ZodType<TParams>;
  execute: (params: TParams) => Promise<unknown>;
}

const SearchParamsSchema = z.object({
  query: z.string().min(1).describe('Search query for the knowledge base'),
  limit: z.number().int().positive().optional().describe('Maximum number of results to return'),
  threshold: z.number().min(0).max(1).optional().describe('Minimum relevance score (0-1)'),
});

type SearchParams = z.infer<typeof SearchParamsSchema>;

const IngestParamsSchema = z.object({
  source: z.string().min(1).describe('File path, directory or URL to ingest'),
});

type IngestParams = z.infer<typeof IngestParamsSchema>;

export function createSearchTool(pipeline: RAGPipeline): RAGTool<SearchParams> {
  return {
    name: 'rag_search',
    description: 'Search the knowledge base using semantic search',
    parameters: SearchParamsSchema,
    execute: async (params) => {
      try {
        const { query, limit, threshold } = SearchParamsSchema.parse(params);
        const results = await pipeline.query(query, { topK: limit, threshold });
        return { success: true, query, results, count: results.length };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

export interface IngestToolOptions {
  /**
   * Restrict local sources to these directories (symlinks are resolved). When set, any
   * path outside them is rejected, and so is a folder that holds a link to a place outside them and
   * any URL that is not http(s). Strongly recommended when the tool is exposed to an LLM.
   */
  allowedRoots?: string[];
  /** Allow http(s) URLs as sources. Defaults to `true`. */
  allowUrls?: boolean;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function hasScheme(source: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(source);
}

/**
 * Whether `source` can only mean a web page. A pipeline with a file loader reads it as a path,
 * where `http://../../secret.txt` leaves the working directory.
 */
function isWebPage(source: string): boolean {
  return (
    /^https?:\/\//i.test(source) && isInside(resolve(source.split('//', 1)[0]!), resolve(source))
  );
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(resolve(path));
  } catch {
    return resolve(path);
  }
}

/**
 * The links directly in a folder, whose files the loaders read, and where they lead. A broken link
 * leads nowhere and is left out. None when `path` is not a folder.
 */
async function linksIn(path: string): Promise<{ link: string; target: string }[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  const links = entries.filter((entry) => entry.isSymbolicLink());
  const resolved = await Promise.all(
    links.map(async ({ name }) => {
      const link = join(path, name);
      const target = await realpath(link).catch(() => undefined);
      return target === undefined ? [] : [{ link, target }];
    })
  );
  return resolved.flat();
}

async function assertAllowedSource(source: string, options: IngestToolOptions): Promise<void> {
  if (options.allowUrls === false && hasScheme(source)) {
    throw new Error('URL sources are not allowed');
  }

  if (!options.allowedRoots || isWebPage(source)) return;

  const roots = await Promise.all(options.allowedRoots.map(canonicalPath));
  const isAllowed = (target: string) => roots.some((root) => isInside(root, target));

  if (!isAllowed(await canonicalPath(source))) {
    throw new Error(`Source "${source}" is outside the allowed directories`);
  }
  for (const { link, target } of await linksIn(resolve(source))) {
    if (!isAllowed(target)) {
      throw new Error(`"${link}" links to a place outside the allowed directories`);
    }
  }
}

export function createIngestTool(
  pipeline: RAGPipeline,
  options: IngestToolOptions = {}
): RAGTool<IngestParams> {
  return {
    name: 'rag_ingest',
    description: 'Ingest documents into the knowledge base',
    parameters: IngestParamsSchema,
    execute: async (params) => {
      try {
        const { source } = IngestParamsSchema.parse(params);
        await assertAllowedSource(source, options);
        const { documents, chunks, unchanged } = await pipeline.ingest(source);
        return { success: true, source, documents, chunks, unchanged };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

export function ragTools(
  pipeline: RAGPipeline,
  ingestOptions?: IngestToolOptions
): [RAGTool<SearchParams>, RAGTool<IngestParams>] {
  return [createSearchTool(pipeline), createIngestTool(pipeline, ingestOptions)];
}
