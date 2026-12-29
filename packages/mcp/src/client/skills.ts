import { SKILL_LIMITS, type Skill, type SkillFile } from '@modelcontextprotocol/client/ext/skills';
import { z } from 'zod';
import type {
  SkillCatalog,
  SkillDiagnostic,
  SkillDiscoveryContext,
  SkillLoader,
  SkillManifest,
} from '@cogitator-ai/types';
import { callDigest } from '../digest';
import { untilAborted } from './abort';
import type { MCPClient } from './mcp-client';

export interface MCPSkillApproval {
  /** Host-assigned label, never the name advertised by the server. */
  server: string;
  /** Changes with the origin, URI, frontmatter or any file in the manifest. */
  revision: string;
  skill: Skill;
  signal?: AbortSignal;
}

export interface MCPSkillLoaderOptions {
  /** Unique, permanent label for this connection, such as "accounts". */
  server: string;
  /** Only these SKILL.md URIs, fetched with skills/get. Omit to walk the server's listing. */
  uris?: readonly string[];
  /** Maximum number of entries considered for approval in one discovery. Default 256. */
  maxSkills?: number;
  /** Called before the skill description reaches the model. Persist decisions by revision. */
  approve: (request: MCPSkillApproval) => boolean | Promise<boolean>;
}

const sourceSchema = z.object({
  server: z
    .string()
    .max(64)
    .regex(/^[a-z][a-z0-9_-]*$/),
  uris: z.array(z.url().endsWith('/SKILL.md')).optional(),
  maxSkills: z.number().int().positive().default(256),
});

interface HeldSkill {
  manifest: SkillManifest;
  skill: Skill;
  paths: Map<string, string>;
  files: Map<string, Promise<SkillFile>>;
}

function pathsOf(uri: string, resources: Exclude<Skill['resources'], string>): Map<string, string> {
  if (
    resources.length > SKILL_LIMITS.files ||
    resources.reduce((sum, file) => sum + file.size, 0) > SKILL_LIMITS.bytes
  ) {
    throw new Error(`MCP skill exceeds ${SKILL_LIMITS.files} files or ${SKILL_LIMITS.bytes} bytes`);
  }
  const root = new URL('.', uri).href;
  const paths = new Map<string, string>();
  for (const resource of resources) {
    const uri = new URL(resource.uri).href;
    if (!uri.startsWith(root)) throw new Error('MCP skill file outside its root');
    const path = uri.slice(root.length).split('/').map(decodeURIComponent).join('/');
    if (/[\p{Cc}\\]/u.test(path) || paths.has(path)) {
      throw new Error('Invalid MCP skill file path');
    }
    paths.set(path, resource.uri);
  }
  return paths;
}

/**
 * A catalog of approved, digest-bound MCP skills. Each discovery holds its own immutable
 * view of the entries. No reads by name, server lookup or automatic refresh during activation.
 */
export class MCPSkillLoader implements SkillLoader {
  private readonly source: z.infer<typeof sourceSchema>;
  private readonly approve: MCPSkillLoaderOptions['approve'];

  constructor(
    private readonly client: MCPClient,
    options: MCPSkillLoaderOptions
  ) {
    this.source = sourceSchema.parse(options);
    if (typeof options.approve !== 'function')
      throw new Error('MCP skills require an approval policy');
    this.approve = options.approve;
  }

  async discover({ signal }: SkillDiscoveryContext = {}): Promise<SkillCatalog> {
    signal?.throwIfAborted();
    const { server, uris, maxSkills } = this.source;
    const diagnostics: SkillDiagnostic[] = [];
    const reject = (uri: string, message: string) => {
      diagnostics.push({ path: `${server}:${uri}`, level: 'error', message });
    };
    const entries: Skill[] = [];
    if (uris) {
      const selected = new Set(uris.map((uri) => new URL(uri).href));
      if (selected.size > maxSkills) throw new RangeError('More MCP skill URIs than maxSkills');
      for (const uri of selected) {
        signal?.throwIfAborted();
        try {
          entries.push(await this.client.getSkill(uri, { signal }));
        } catch (error) {
          signal?.throwIfAborted();
          reject(uri, error instanceof Error ? error.message : String(error));
        }
      }
    } else {
      const listing = await this.client.listSkills({
        signal,
        onInvalid: ({ uri, index, reason }) => reject(uri ?? `#${index}`, reason),
      });
      if (listing.length > maxSkills) {
        diagnostics.push({
          path: server,
          level: 'warning',
          message: `Considering only the first ${maxSkills} MCP skills`,
        });
      }
      for (const skill of listing.slice(0, maxSkills)) entries.push(skill);
    }
    const held = new Map<string, HeldSkill>();
    const names = new Set<string>();
    const collisions = new Set<string>();
    for (const {
      frontmatter: { name },
    } of entries) {
      if (names.has(name)) collisions.add(name);
      names.add(name);
    }
    for (const skill of entries) {
      signal?.throwIfAborted();
      const { uri, resources, frontmatter } = skill;
      const origin = `${server}:${uri}`;
      if (resources === 'dynamic') {
        reject(uri, 'Cannot verify dynamic MCP skills');
        continue;
      }
      let paths: Map<string, string>;
      try {
        paths = pathsOf(uri, resources);
      } catch (error) {
        reject(uri, error instanceof Error ? error.message : String(error));
        continue;
      }
      const revision = callDigest(origin, {
        frontmatter,
        resources: [...resources].sort((a, b) => (a.uri < b.uri ? -1 : 1)),
      });
      const approved = await untilAborted(
        Promise.resolve(this.approve({ server, revision, skill: structuredClone(skill), signal })),
        signal
      );
      if (approved !== true) continue;

      const suffix = collisions.has(frontmatter.name)
        ? `:${callDigest(uri, null).slice(0, 12)}`
        : '';
      const name = `${server}:${frontmatter.name}${suffix}`;
      if (held.has(name)) throw new Error(`Ambiguous MCP skill "${name}"`);
      const manifest: SkillManifest = {
        source: 'mcp',
        name,
        location: `${origin}#${revision}`,
        description: `[MCP ${server}] ${frontmatter.description}`,
      };
      held.set(name, { manifest, skill, paths, files: new Map() });
    }

    const lookup = (name: string): HeldSkill => {
      signal?.throwIfAborted();
      const entry = held.get(name);
      if (!entry) throw new Error(`Unknown MCP skill "${name}"`);
      return entry;
    };
    const read = (name: string, path: string): Promise<SkillFile> => {
      const entry = lookup(name);
      const uri = entry.paths.get(path);
      if (!uri) throw new Error(`Unlisted file of MCP skill "${name}"`);
      const cached = entry.files.get(uri);
      if (cached) return cached;
      const file = this.client
        .readSkillFile(entry.skill, uri, { signal })
        .catch((error: unknown) => {
          entry.files.delete(uri);
          throw error;
        });
      entry.files.set(uri, file);
      return file;
    };
    return {
      skills: [...held.values()].map(({ manifest }) => manifest),
      diagnostics,
      get: (name) => held.get(name)?.manifest,
      body: async (name) => {
        const file = await read(name, 'SKILL.md');
        if (file.body === undefined) throw new Error('Missing verified MCP skill body');
        return file.body;
      },
      files: async (name) => [...lookup(name).paths.keys()].filter((path) => path !== 'SKILL.md'),
      readFile: async (name, path) => {
        const file = await read(name, path);
        return file.text ?? new TextDecoder('utf-8', { fatal: true }).decode(file.bytes);
      },
    };
  }
}
