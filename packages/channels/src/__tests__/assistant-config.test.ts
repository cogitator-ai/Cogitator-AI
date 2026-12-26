import { describe, it, expect } from 'vitest';
import { AssistantConfigSchema } from '../assistant-config';

const base = {
  name: 'test',
  personality: 'Bot',
  llm: { provider: 'openai', model: 'openai/gpt-4o' },
};

describe('AssistantConfigSchema', () => {
  it('fills in what a minimal config leaves out', () => {
    expect(AssistantConfigSchema.parse(base)).toEqual({
      ...base,
      channels: {},
      capabilities: {},
      memory: { adapter: 'sqlite', autoExtract: true, knowledgeGraph: true },
    });
    expect(
      AssistantConfigSchema.parse({ ...base, stream: {}, rateLimit: {}, security: {} })
    ).toMatchObject({
      stream: { flushInterval: 600, minChunkSize: 30 },
      rateLimit: { maxPerMinute: 30 },
      security: { dmPolicy: 'open', groupPolicy: 'open' },
    });
  });

  it('keeps every setting of a full config', () => {
    const full = {
      ...base,
      channels: { telegram: { ownerIds: ['123'] }, discord: { ownerIds: ['456'] }, slack: {} },
      capabilities: {
        webSearch: true,
        fileSystem: { paths: ['/tmp'] },
        github: true,
        deviceTools: false,
        browser: true,
        scheduler: true,
        rag: { paths: ['/docs'] },
      },
      mcpServers: {
        weather: { command: 'weather-mcp', args: ['--port', '3000'], requiresApproval: false },
      },
      memory: {
        adapter: 'postgres',
        path: '/data/memory.db',
        autoExtract: false,
        knowledgeGraph: false,
        compaction: { threshold: 100 },
      },
      security: { dmPolicy: 'pairing', groupPolicy: 'allowlist', groupAllowlist: ['g1'] },
      session: { queueMode: 'collect', threadKey: 'legacy' },
      stream: { flushInterval: 500, minChunkSize: 20 },
      rateLimit: { maxPerMinute: 10 },
    };
    expect(AssistantConfigSchema.parse(full)).toEqual(full);
  });

  it.each([
    ['no name', { name: undefined }],
    ['no model', { llm: { provider: 'google' } }],
    ['a provider it does not know', { llm: { provider: 'invalid', model: 'm' } }],
    ['a memory adapter it does not know', { memory: { adapter: 'mysql' } }],
    ['a policy it does not know', { security: { dmPolicy: 'friends' } }],
  ])('refuses a config with %s', (_name, change) => {
    expect(AssistantConfigSchema.safeParse({ ...base, ...change }).success).toBe(false);
  });

  it('checks the email channel: addresses, allow list entries and the webhook provider', () => {
    const parsed = AssistantConfigSchema.parse({
      ...base,
      channels: {
        email: {
          address: ' Bot@Example.com ',
          ownerIds: ['Me@Example.com'],
          allowFrom: ['example.org', '*.example.net', 'ann@example.com', '*'],
          webhook: { provider: 'postmark' },
        },
      },
    });
    expect(parsed.channels.email).toMatchObject({
      address: 'bot@example.com',
      ownerIds: ['me@example.com'],
      webhook: { provider: 'postmark', port: 8788 },
    });
    const valid = (email: Record<string, unknown>) =>
      AssistantConfigSchema.safeParse({ ...base, channels: { email } }).success;
    expect(valid({ address: 'not-an-address' })).toBe(false);
    expect(valid({ ownerIds: ['me'] })).toBe(false);
    expect(valid({ allowFrom: ['localhost'] })).toBe(false);
    expect(valid({ allowFrom: ['ann @example.com'] })).toBe(false);
    expect(valid({ webhook: { provider: 'ses' } })).toBe(false);
    expect(valid({ webhook: { provider: 'mailgun', path: 'email' } })).toBe(false);
    expect(valid({ senderAuth: 'maybe' })).toBe(false);
    expect(valid({ imap: {}, smtp: { port: 587 } })).toBe(true);
  });

  it('checks the GitHub channel: repositories, webhook path and numeric owner ids', () => {
    const parsed = AssistantConfigSchema.parse({
      ...base,
      channels: {
        github: {
          ownerIds: [583231, '42'],
          repositories: ['acme/widgets', 'tools/*'],
          associations: ['OWNER', 'CONTRIBUTOR'],
        },
      },
    });
    expect(parsed.channels.github).toMatchObject({
      ownerIds: ['583231', '42'],
      webhook: { port: 8787 },
      associations: ['OWNER', 'CONTRIBUTOR'],
    });
    const valid = (github: Record<string, unknown>) =>
      AssistantConfigSchema.safeParse({ ...base, channels: { github } }).success;
    expect(valid({ repositories: ['acme'] })).toBe(false);
    expect(valid({ repositories: ['acme/widgets/extra'] })).toBe(false);
    expect(valid({ repositories: ['acme /widgets'] })).toBe(false);
    expect(valid({ webhook: { path: 'github/webhook' } })).toBe(false);
    expect(valid({ associations: ['FRIEND'] })).toBe(false);
    expect(valid({ associations: 'any' })).toBe(true);
  });

  it('checks the Teams channel: tenants, the webhook and a multi-tenant bot without tenants', () => {
    const parsed = AssistantConfigSchema.parse({
      ...base,
      channels: { teams: { ownerIds: ['aad-owner'], tenants: ['contoso'] } },
    });
    expect(parsed.channels.teams).toMatchObject({
      ownerIds: ['aad-owner'],
      tenants: ['contoso'],
      webhook: { port: 3978 },
    });
    const valid = (teams: Record<string, unknown>) =>
      AssistantConfigSchema.safeParse({ ...base, channels: { teams } }).success;
    expect(valid({})).toBe(true);
    expect(valid({ tenants: '*' })).toBe(true);
    expect(valid({ tenants: [] })).toBe(false);
    expect(valid({ tenants: [''] })).toBe(false);
    expect(valid({ webhook: { path: 'api/messages' } })).toBe(false);
    expect(valid({ appType: 'MultiTenant' })).toBe(false);
    expect(valid({ appType: 'MultiTenant', tenants: '*' })).toBe(true);
    expect(valid({ appType: 'UserAssignedMSI' })).toBe(false);
    expect(valid({ trigger: 'everything' })).toBe(false);
  });
});
