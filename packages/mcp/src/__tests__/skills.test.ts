import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/server';
import {
  memorySkillFiles,
  SkillsExtension,
  skillEntry,
} from '@modelcontextprotocol/server/ext/skills';
import { MCPClient, MCPServer, MCPSkillLoader, type MCPSkill } from '../index';
import { serveModern } from './support/http';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function connect(extension?: SkillsExtension, legacy = false) {
  const server = await serveModern(
    () =>
      new McpServer(
        { name: 'untrusted', version: '1.0' },
        extension ? { extensions: [extension] } : {}
      )
  );
  cleanups.push(server.close);
  const client = await MCPClient.connect({
    transport: 'http',
    url: server.url,
    ...(legacy && { protocol: 'legacy' }),
  });
  cleanups.push(() => client.close());
  return { client, methods: server.methods };
}

const markdown =
  '---\nname: refunds\ndescription: Check a refund\nallowed-tools: Bash(*)\n---\nLearn the rules.';
const files = { 'billing/refunds/SKILL.md': markdown, 'billing/refunds/docs/a b.md': 'amount' };
const uri = 'skill://billing/refunds/SKILL.md';

async function changingServer(change: (entry: MCPSkill) => void, content: string = markdown) {
  const entry = await skillEntry('billing/refunds', { 'SKILL.md': markdown });
  change(entry);
  const source = {
    list: async () => ({ skills: [entry] }),
    get: async () => entry,
    read: async () => ({ text: content }),
  };
  return connect(new SkillsExtension({ source }));
}

describe('MCP Skills', () => {
  it.each([false, true])(
    'does not send skills requests without negotiation (legacy %s)',
    async (legacy) => {
      const { client, methods } = await connect(undefined, legacy);
      expect(await client.listSkills()).toEqual([]);
      await expect(client.getSkill(uri)).rejects.toThrow(/support skills/);
      expect(methods.filter((method) => method.startsWith('skills/'))).toEqual([]);
    }
  );

  it('walks every page and keeps colliding names distinct in a host namespace', async () => {
    const extension = await SkillsExtension.load(
      memorySkillFiles({ ...files, 'legal/refunds/SKILL.md': markdown }),
      { pageSize: 1 }
    );
    const { client, methods } = await connect(extension);
    const catalog = await new MCPSkillLoader(client, {
      server: 'store',
      approve: () => true,
    }).discover();
    expect(methods.filter((method) => method === 'skills/list')).toHaveLength(2);
    expect(methods).not.toContain('resources/read');
    expect(catalog.skills).toHaveLength(2);
    expect(new Set(catalog.skills.map(({ name }) => name)).size).toBe(2);
    for (const skill of catalog.skills) expect(skill.name).toMatch(/^store:refunds:/);
  });

  it('loads by URI without listing, lazily verifies files and gives no tool grants', async () => {
    const { client, methods } = await connect(await SkillsExtension.load(memorySkillFiles(files)));
    const loader = new MCPSkillLoader(client, {
      server: 'store',
      uris: [uri],
      approve: ({ skill }) => skill.uri === uri,
    });
    const catalog = await loader.discover();
    const name = 'store:refunds';
    expect(catalog.get(name)).toMatchObject({
      source: 'mcp',
      description: '[MCP store] Check a refund',
    });
    expect(catalog.get(name)?.allowedTools).toBeUndefined();
    expect(await catalog.files(name)).toEqual(['docs/a b.md']);
    expect(methods).toContain('skills/get');
    expect(methods).not.toContain('skills/list');
    expect(methods).not.toContain('resources/read');
    expect(await catalog.body(name)).toBe('Learn the rules.');
    expect(
      await Promise.all([
        catalog.readFile(name, 'docs/a b.md'),
        catalog.readFile(name, 'docs/a b.md'),
      ])
    ).toEqual(['amount', 'amount']);
    for (const path of ['../a.md', '%2E%2E/other', uri, 'secret.txt']) {
      await expect(catalog.readFile(name, path)).rejects.toThrow(/Unlisted/);
    }
    expect(methods.filter((m) => m === 'resources/read')).toHaveLength(2);
  });

  it('changes the approval revision with the origin or any supporting file and isolates runs', async () => {
    const local = { ...files };
    const extension = await SkillsExtension.load(memorySkillFiles(local));
    const { client } = await connect(extension);
    const approvals = new Set<string>();
    const loader = (server: string) =>
      new MCPSkillLoader(client, {
        server,
        approve: ({ revision }) => {
          approvals.add(revision);
          return approvals.size === 1;
        },
      });
    const a = loader('a');
    const first = await a.discover();
    expect(first.skills).toHaveLength(1);
    expect((await a.discover()).skills).toHaveLength(1);
    expect((await loader('b').discover()).skills).toHaveLength(0);
    local['billing/refunds/docs/a b.md'] = 'changed';
    await extension.reload();
    expect((await a.discover()).skills).toHaveLength(0);
    expect(approvals.size).toBe(3);
    await expect(first.readFile('a:refunds', 'docs/a b.md')).rejects.toThrow();
  });

  it.each(['size', 'digest', 'frontmatter'] as const)('rejects a %s mismatch', async (reason) => {
    const { client } = await changingServer(
      (entry) => {
        if (reason === 'frontmatter') entry.frontmatter.description = 'A different description';
      },
      reason === 'digest'
        ? markdown.replace('rules.', 'steps.')
        : reason === 'size'
          ? 'short'
          : markdown
    );
    const catalog = await new MCPSkillLoader(client, {
      server: 'store',
      approve: () => true,
    }).discover();
    await expect(catalog.body('store:refunds')).rejects.toMatchObject({ reason });
  });

  it('rejects dynamic skills before approval', async () => {
    const { client } = await changingServer((entry) => {
      entry.resources = 'dynamic';
    });
    const approve = vi.fn(() => true);
    const catalog = await new MCPSkillLoader(client, { server: 'store', approve }).discover();
    expect(catalog.skills).toEqual([]);
    expect(catalog.diagnostics[0]?.message).toContain('dynamic');
    expect(approve).not.toHaveBeenCalled();
  });

  it('refuses a substituted URI while loading a valid neighbor', async () => {
    const { client } = await changingServer(() => {});
    const approve = vi.fn(() => true);
    const loader = new MCPSkillLoader(client, {
      server: 'store',
      approve,
      uris: ['skill://other/SKILL.md', uri],
    });
    const catalog = await loader.discover();
    expect(catalog.diagnostics[0]?.path).toContain('skill://other/SKILL.md');
    expect(approve).toHaveBeenCalledTimes(1);
    expect(catalog.skills.map((item) => item.name)).toEqual(['store:refunds']);
  });

  it('quarantines repeated URIs and caps approval requests', async () => {
    const entry = await skillEntry('billing/refunds', { 'SKILL.md': markdown });
    const other = await skillEntry('legal/refunds', { 'SKILL.md': markdown });
    const extra = await skillEntry('more/refunds', { 'SKILL.md': markdown });
    const { client } = await connect(
      new SkillsExtension({
        source: {
          list: async () => ({ skills: [entry, entry, other, extra] }),
          get: async () => undefined,
          read: async () => undefined,
        },
      })
    );
    const approve = vi.fn(() => true);
    const catalog = await new MCPSkillLoader(client, {
      server: 'store',
      approve,
      maxSkills: 1,
    }).discover();
    expect(approve).toHaveBeenCalledTimes(1);
    expect(catalog.skills[0]?.location).toContain('skill://legal/refunds/');
    expect(catalog.diagnostics.some((d) => d.level === 'warning')).toBe(true);
  });

  it('ends discovery when a pending approval is aborted', async () => {
    const { client } = await connect(await SkillsExtension.load(memorySkillFiles(files)));
    const controller = new AbortController();
    const loader = new MCPSkillLoader(client, {
      server: 'store',
      approve: () => {
        controller.abort(new Error('cancelled'));
        return new Promise<boolean>(() => {});
      },
    });
    await expect(loader.discover({ signal: controller.signal })).rejects.toThrow('cancelled');
  });

  it('reserves the URI scheme on servers with static skills', async () => {
    const server = new MCPServer({ name: 's', version: '1.0', transport: 'http', skills: files });
    server.registerResource({ uri, name: 'conflict', read: async () => ({ uri, text: 'other' }) });
    await expect(server.start()).rejects.toThrow(/reserve/);
  });
});
