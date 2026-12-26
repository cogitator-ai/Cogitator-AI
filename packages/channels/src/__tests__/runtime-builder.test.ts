import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeBuilder } from '../runtime-builder';
import { createHookRegistry } from '../hooks';
import { SimpleTimerStore } from '../simple-timer-store';
import type { AssistantConfigInput } from '../assistant-config';
import type { ToolContext } from '@cogitator-ai/types';

const home = vi.hoisted(() => ({ dir: '/home/nobody' }));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => home.dir,
}));

let mockFormatForPrompt = vi.fn().mockResolvedValue('');

const slackConfigs = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const cogitatorInstances = vi.hoisted(() => [] as Array<{ config: unknown }>);

vi.mock('../channels/slack', () => ({
  slackChannel: (config: Record<string, unknown>) => {
    slackConfigs.push(config);
    return {
      type: 'slack',
      onMessage: () => undefined,
      start: async () => undefined,
      stop: async () => undefined,
    };
  },
}));

const socialConfigs = vi.hoisted(() => ({
  bluesky: [] as Array<Record<string, unknown>>,
  threads: [] as Array<Record<string, unknown>>,
  github: [] as Array<Record<string, unknown>>,
  email: [] as Array<Record<string, unknown>>,
  teams: [] as Array<Record<string, unknown>>,
}));

const stubChannel = (type: string) => ({
  type,
  onMessage: () => undefined,
  start: async () => undefined,
  stop: async () => undefined,
});

vi.mock('../channels/bluesky/channel', () => ({
  blueskyChannel: (config: Record<string, unknown>) => {
    socialConfigs.bluesky.push(config);
    return stubChannel('bluesky');
  },
}));

vi.mock('../channels/threads/channel', () => ({
  threadsChannel: (config: Record<string, unknown>) => {
    socialConfigs.threads.push(config);
    return stubChannel('threads');
  },
}));

vi.mock('../channels/github/channel', () => ({
  githubChannel: (config: Record<string, unknown>) => {
    socialConfigs.github.push(config);
    return stubChannel('github');
  },
}));

vi.mock('../channels/teams/channel', () => ({
  teamsChannel: (config: Record<string, unknown>) => {
    socialConfigs.teams.push(config);
    return stubChannel('teams');
  },
}));

vi.mock('../channels/email/channel', () => ({
  emailChannel: (config: Record<string, unknown>) => {
    socialConfigs.email.push(config);
    return stubChannel('email');
  },
}));

const whatsappConfigs = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const webchatConfigs = vi.hoisted(
  () => [] as Array<{ port: number; path?: string; auth?: (token: string) => boolean }>
);
const sentTexts = vi.hoisted(() => [] as string[]);

vi.mock('../channels/whatsapp', () => ({
  whatsappChannel: (config: Record<string, unknown>) => {
    whatsappConfigs.push(config);
    return {
      type: 'whatsapp',
      onMessage: () => undefined,
      start: async () => undefined,
      stop: async () => undefined,
      sendText: async (_channelId: string, text: string) => {
        sentTexts.push(text);
        return `sent_${sentTexts.length}`;
      },
      editText: async () => undefined,
      sendFile: async () => undefined,
      sendTyping: async () => undefined,
    };
  },
}));

vi.mock('../channels/webchat', () => ({
  webchatChannel: (config: { port: number; path?: string; auth?: (token: string) => boolean }) => {
    webchatConfigs.push(config);
    return {
      type: 'webchat',
      onMessage: () => undefined,
      start: async () => undefined,
      stop: async () => undefined,
    };
  },
}));

vi.mock('@cogitator-ai/memory', () => {
  class MockSQLiteAdapter {
    provider = 'sqlite' as const;
    connect = vi.fn().mockResolvedValue({ success: true });
    disconnect = vi.fn().mockResolvedValue({ success: true });
    constructor(_config: unknown) {}
  }

  class MockSQLiteGraphAdapter {
    initialize = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
    addNode = vi.fn().mockResolvedValue({ success: true, data: { id: 'n1' } });
    queryNodes = vi.fn().mockResolvedValue({ success: true, data: [] });
    deleteNode = vi.fn().mockResolvedValue({ success: true });
    searchNodesSemantic = vi.fn().mockResolvedValue({ success: true, data: [] });
    constructor(_config: unknown) {}
  }

  class MockCoreFactsStore {
    initialize = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
    get formatForPrompt() {
      return mockFormatForPrompt;
    }
    set = vi.fn().mockResolvedValue(undefined);
    get = vi.fn().mockResolvedValue(null);
    getAll = vi.fn().mockResolvedValue({});
    constructor(_config: unknown) {}
  }

  class MockSessionManager {
    constructor(_adapter: unknown) {}
    getOrCreate = vi.fn().mockResolvedValue({ id: 's1', messageCount: 0 });
    incrementMessageCount = vi.fn().mockResolvedValue(undefined);
  }

  class MockCompactionService {
    constructor(_config: unknown) {}
    compact = vi.fn().mockResolvedValue(undefined);
  }

  class MockLLMEntityExtractor {
    extract = vi
      .fn()
      .mockResolvedValue({ entities: [], relations: [], text: '', timestamp: new Date() });
    constructor(_backend: unknown, _config?: unknown) {}
  }

  return {
    SQLiteAdapter: MockSQLiteAdapter,
    SQLiteGraphAdapter: MockSQLiteGraphAdapter,
    CoreFactsStore: MockCoreFactsStore,
    SessionManager: MockSessionManager,
    CompactionService: MockCompactionService,
    LLMEntityExtractor: MockLLMEntityExtractor,
    createEmbeddingService: vi.fn(),
    InMemoryEmbeddingAdapter: vi.fn(),
    MemoryItems: vi.fn(),
    isMemoryItemAdapter: () => false,
  };
});

vi.mock('@cogitator-ai/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cogitator-ai/core')>();
  const makeTool = (name: string, description: string) => ({
    name,
    description,
    parameters: {},
    execute: vi.fn().mockResolvedValue({}),
  });

  class Agent {
    id: string;
    name: string;
    config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.id = `agent_test`;
      this.name = config.name as string;
      this.config = { temperature: 0.7, maxIterations: 10, timeout: 120000, ...config };
    }
    get model() {
      return this.config.model;
    }
    get instructions() {
      return this.config.instructions;
    }
    get tools() {
      return (this.config.tools as unknown[]) ?? [];
    }
  }

  class MockCogitator {
    close = vi.fn().mockResolvedValue(undefined);
    run = vi.fn().mockResolvedValue({ output: 'ok' });
    tools = { register: vi.fn() };
    getLLMBackend = vi.fn().mockReturnValue({
      chat: vi.fn().mockResolvedValue({
        id: '1',
        content: '{}',
        finishReason: 'stop',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      }),
    });
    constructor(public config: unknown) {
      cogitatorInstances.push(this);
    }
  }

  const builtinTools = [
    makeTool('calculator', 'Perform mathematical calculations'),
    makeTool('datetime', 'Get current date and time'),
    makeTool('web_search', 'Search the web'),
    makeTool('github_api', 'GitHub API'),
    makeTool('file_read', 'Read a file'),
    makeTool('file_write', 'Write a file'),
    makeTool('file_list', 'List files'),
    makeTool('file_exists', 'Check if file exists'),
    makeTool('file_delete', 'Delete a file'),
  ];

  function createMemoryTools(_config: Record<string, unknown>) {
    return [
      makeTool('remember', 'Save a fact'),
      makeTool('recall', 'Search memories'),
      makeTool('forget', 'Delete facts'),
    ];
  }

  function createSchedulerTools(_config: Record<string, unknown>) {
    return [
      makeTool('schedule_task', 'Schedule a task'),
      makeTool('list_tasks', 'List tasks'),
      makeTool('cancel_task', 'Cancel a task'),
    ];
  }

  function createCapabilitiesTool(_capDoc: string) {
    return makeTool('lookup_capabilities', 'Check capabilities');
  }

  function createDeviceTools() {
    return [
      makeTool('clipboard_read', 'Read clipboard'),
      makeTool('clipboard_write', 'Write clipboard'),
      makeTool('system_info', 'System info'),
      makeTool('screenshot', 'Take screenshot'),
    ];
  }

  function parseModel(modelString: string) {
    if (modelString.includes('/')) {
      const [provider, ...rest] = modelString.split('/');
      return { provider, model: rest.join('/') };
    }
    return { provider: null, model: modelString };
  }

  function toolFactory(config: Record<string, unknown>) {
    return {
      ...config,
      toJSON: () => ({
        name: config.name,
        description: config.description,
        parameters: { type: 'object', properties: {} },
      }),
    };
  }

  return {
    Agent,
    Cogitator: MockCogitator,
    builtinTools,
    createMemoryTools,
    createSchedulerTools,
    createCapabilitiesTool,
    createDeviceTools,
    parseModel,
    restrictFileTools: actual.restrictFileTools,
    pendingQuestions: actual.pendingQuestions,
    experimental_createCronEngine: actual.experimental_createCronEngine,
    experimental_createTriggerEvent: actual.experimental_createTriggerEvent,
    experimental_agentTaskInput: actual.experimental_agentTaskInput,
    experimental_Scheduler: actual.experimental_Scheduler,
    verifyGitHubSignature: actual.verifyGitHubSignature,
    verifyMailgunSignature: actual.verifyMailgunSignature,
    secretsEqual: actual.secretsEqual,
    tool: toolFactory,
  };
});

const mcpServerTools = vi.hoisted(() => new Map<string, string[]>());
const mcpToolOptions = vi.hoisted(
  () =>
    new Map<
      string,
      { namePrefix?: string; requiresApproval?: boolean; server?: string } | undefined
    >()
);

/** The model catalogue as it ships: without this every build here downloads it. */
vi.mock('@cogitator-ai/models', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cogitator-ai/models')>()),
  initializeModels: async () => undefined,
}));

const connectMcp = vi.hoisted(() =>
  vi.fn(async (config: { command: string }) => ({
    getTools: async (options?: {
      namePrefix?: string;
      requiresApproval?: boolean;
      server?: string;
    }) => {
      mcpToolOptions.set(config.command, options);
      return (mcpServerTools.get(config.command) ?? []).map((name) => ({
        name: `${options?.namePrefix ?? ''}${name}`,
        description: `${name} on ${config.command}`,
        parameters: {},
        execute: vi.fn(),
      }));
    },
    close: vi.fn(async () => undefined),
  }))
);

vi.mock('@cogitator-ai/mcp', () => ({ MCPClient: { connect: connectMcp } }));

const browserConfigs = vi.hoisted(() => [] as unknown[]);

vi.mock('@cogitator-ai/browser', () => ({
  BrowserSession: class {
    constructor(config: unknown) {
      browserConfigs.push(config);
    }
    close = async () => undefined;
  },
  browserTools: () => [],
}));

const minimalConfig = {
  name: 'test-bot',
  personality: 'Helpful assistant',
  llm: { provider: 'google', model: 'google/gemini-2.5-flash' },
  channels: {},
  capabilities: {},
  memory: { adapter: 'sqlite', path: ':memory:' },
} satisfies AssistantConfigInput;

const toolNames = (agent: { tools: readonly { name: string }[] }) => agent.tools.map((t) => t.name);

describe('RuntimeBuilder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFormatForPrompt = vi.fn().mockResolvedValue('');
    home.dir = mkdtempSync(join(tmpdir(), 'runtime-builder-'));
  });

  afterEach(() => {
    rmSync(home.dir, { recursive: true, force: true });
  });

  it('gives an assistant its personality, memory and the basic tools by default', async () => {
    const built = await new RuntimeBuilder(minimalConfig, { GOOGLE_API_KEY: 'my-key' }).build();

    expect(built.agent.name).toBe('test-bot');
    expect(built.agent.model).toBe('google/gemini-2.5-flash');
    expect(built.agent.instructions).toContain('Helpful assistant');
    expect(toolNames(built.agent)).toEqual([
      'calculator',
      'datetime',
      'remember',
      'recall',
      'forget',
      'download_stt_model',
      'lookup_capabilities',
    ]);
    expect(built.scheduler).toBeNull();
    await built.cleanup();
    expect(built.cogitator.close).toHaveBeenCalledTimes(1);
  });

  it.each<[string, AssistantConfigInput['capabilities'], string[]]>([
    ['webSearch', { webSearch: true }, ['web_search']],
    ['github', { github: true }, ['github_api']],
    [
      'fileSystem',
      { fileSystem: { paths: ['/tmp'] } },
      ['file_read', 'file_write', 'file_list', 'file_exists', 'file_delete'],
    ],
    ['scheduler', { scheduler: true }, ['schedule_task', 'list_tasks', 'cancel_task']],
    [
      'deviceTools',
      { deviceTools: true },
      ['clipboard_read', 'clipboard_write', 'system_info', 'screenshot'],
    ],
  ])('adds the tools of the %s capability only', async (_name, capabilities, added) => {
    const env = { GOOGLE_API_KEY: 'k', TAVILY_API_KEY: 'k' };
    const memory = { ...minimalConfig.memory, knowledgeGraph: false };
    const plain = await new RuntimeBuilder({ ...minimalConfig, memory }, env).build();
    const built = await new RuntimeBuilder({ ...minimalConfig, memory, capabilities }, env).build();

    const before = toolNames(plain.agent);
    expect(toolNames(built.agent).filter((name) => !before.includes(name))).toEqual(added);
    expect(before).not.toContain('remember');
    expect(built.scheduler !== null).toBe(added.includes('schedule_task'));
    await built.cleanup();
    await plain.cleanup();
  });

  it.each<[AssistantConfigInput['llm'], Record<string, string>, Record<string, unknown>]>([
    [{ provider: 'google', model: 'g' }, { GEMINI_API_KEY: 'k' }, { google: { apiKey: 'k' } }],
    [{ provider: 'openai', model: 'g' }, { OPENAI_API_KEY: 'k' }, { openai: { apiKey: 'k' } }],
    [
      { provider: 'anthropic', model: 'g' },
      { ANTHROPIC_API_KEY: 'k' },
      { anthropic: { apiKey: 'k' } },
    ],
    [
      { provider: 'ollama', model: 'g' },
      { OLLAMA_URL: 'http://box:1' },
      { ollama: { baseUrl: 'http://box:1', apiKey: undefined } },
    ],
  ])('runs %j with the key of its provider', async (llm, env, providers) => {
    const built = await new RuntimeBuilder({ ...minimalConfig, llm }, env).build();
    expect(cogitatorInstances.at(-1)?.config).toEqual({
      llm: { defaultModel: `${llm.provider}/g`, providers },
    });
    expect(built.agent.model).toBe(`${llm.provider}/g`);
    await built.cleanup();
  });

  describe('who may use the assistant', () => {
    const from = (userId: string, text: string) => ({
      id: `${userId}-${text}`,
      channelType: 'whatsapp',
      channelId: `${userId}@s.whatsapp.net`,
      userId,
      text,
      raw: {},
    });
    const channels = { whatsapp: { ownerIds: ['1000'] } };

    async function assistant(config: Partial<AssistantConfigInput>) {
      sentTexts.length = 0;
      const built = await new RuntimeBuilder(
        { ...minimalConfig, channels, ...config },
        { GOOGLE_API_KEY: 'k' }
      ).build();
      const answered = () =>
        vi.mocked(built.cogitator.run).mock.calls.map(([, options]) => options.input);
      return { built, answered };
    }

    it('answers only the owner and the people allowed when dmPolicy says so', async () => {
      const { built, answered } = await assistant({
        security: { dmPolicy: 'allowlist', allowlist: ['whatsapp:2000'] },
      });
      await built.gateway.injectMessage(from('1000', 'owner'));
      await built.gateway.injectMessage(from('2000', 'friend'));
      await built.gateway.injectMessage(from('3000', 'stranger'));

      expect(answered()).toEqual(['owner', 'friend']);
      expect(sentTexts).toEqual(['ok', 'ok', 'Not authorized.']);
      await built.cleanup();
    });

    it('holds everyone but the owner to rateLimit', async () => {
      const { built, answered } = await assistant({ rateLimit: { maxPerMinute: 1 } });
      for (const text of ['one', 'two']) await built.gateway.injectMessage(from('3000', text));
      expect(answered()).toEqual(['one']);
      await built.cleanup();
    });

    it('takes /model from the owner, for one user or for everyone', async () => {
      const { built, answered } = await assistant({});
      const models = () => vi.mocked(built.cogitator.run).mock.calls.map(([agent]) => agent.model);

      await built.gateway.injectMessage(from('3000', '/model big'));
      expect(answered()).toEqual(['/model big']);
      await built.gateway.injectMessage(from('1000', '/model big @3000'));
      await built.gateway.injectMessage(from('3000', 'a'));
      await built.gateway.injectMessage(from('2000', 'b'));
      await built.gateway.injectMessage(from('1000', '/model openai/all'));
      await built.gateway.injectMessage(from('2000', 'c'));

      expect(answered()).toEqual(['/model big', 'a', 'b', 'c']);
      expect(models()).toEqual([
        'google/gemini-2.5-flash',
        'google/big',
        'google/gemini-2.5-flash',
        'openai/all',
      ]);
      await built.cleanup();
    });

    it('lets only the owner of a channel change the configuration through the tools', async () => {
      const configPath = join(home.dir, 'cogitator.yml');
      writeFileSync(configPath, '{"name":"bot"}');
      const onRestart = vi.fn();
      const built = await new RuntimeBuilder(
        { ...minimalConfig, channels, capabilities: { selfConfig: true } },
        { GOOGLE_API_KEY: 'k' },
        {
          configPath,
          configHelpers: {
            parseYaml: (text) => JSON.parse(text) as unknown,
            stringifyYaml: (value) => JSON.stringify(value),
            validateConfig: (value) => value,
          },
          onRestart,
        }
      ).build();
      const update = built.agent.tools.find((t) => t.name === 'config_update');
      const as = async (channelType?: string, userId?: string) => {
        const context = { channelType, userId } as ToolContext;
        const result = await update?.execute({ updates: { name: 'new' } }, context);
        return (result as { success: boolean }).success;
      };

      expect(await as('whatsapp', '3000')).toBe(false);
      expect(await as('telegram', '1000')).toBe(false);
      expect(await as(undefined, '1000')).toBe(false);
      expect(await as()).toBe(false);
      expect(onRestart).not.toHaveBeenCalled();
      expect(await as('whatsapp', '1000')).toBe(true);
      expect(await as('terminal')).toBe(true);
      expect(onRestart).toHaveBeenCalledTimes(2);
      await built.cleanup();
    });
  });

  it('fires the tasks that came due while it was off', async () => {
    sentTexts.length = 0;
    const persistPath = join(home.dir, '.cogitator', 'timers.json');
    const due = (description: string) => ({
      workflowId: 'heartbeat',
      runId: 'scheduler',
      nodeId: 'task',
      firesAt: Date.now() - 1000,
      type: 'fixed' as const,
      metadata: { description, channel: 'whatsapp', channelId: 'chat', userId: '1000' },
    });
    await new SimpleTimerStore({ persistPath }).schedule(due('Stretch'));

    const { agent, gateway, cleanup } = await new RuntimeBuilder(
      { ...minimalConfig, channels: { whatsapp: {} }, capabilities: { scheduler: true } },
      { GOOGLE_API_KEY: 'k' }
    ).build();
    expect(agent.instructions).toContain('schedule_task');
    await vi.waitFor(() => expect(sentTexts).toEqual(['ok']));
    await gateway.idle();
    await cleanup();
    await vi.waitFor(async () =>
      expect(await new SimpleTimerStore({ persistPath }).getOverdue()).toEqual([])
    );
  });

  it('starts without an MCP server that does not connect, and closes the others', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    connectMcp.mockRejectedValueOnce(new Error('spawn ENOENT'));
    mcpServerTools.set('good-mcp', ['search']);
    const built = await new RuntimeBuilder(
      {
        ...minimalConfig,
        mcpServers: { bad: { command: 'bad', args: [] }, good: { command: 'good-mcp', args: [] } },
      },
      { GOOGLE_API_KEY: 'k' }
    ).build();

    expect(toolNames(built.agent)).toContain('mcp_good_search');
    expect(warn.mock.calls.some((call) => String(call[0]).includes('"bad"'))).toBe(true);
    const client = await connectMcp.mock.results.at(-1)?.value;
    await built.cleanup();
    expect(client?.close).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('rejects a config the schema refuses', () => {
    expect(() => new RuntimeBuilder({ ...minimalConfig, name: 42 } as never, {})).toThrow();
  });

  it('passes SLACK_APP_TOKEN and SLACK_PORT to the Slack channel', async () => {
    slackConfigs.length = 0;
    const config: AssistantConfigInput = { ...minimalConfig, channels: { slack: {} } };
    const env = {
      GOOGLE_API_KEY: 'test-key',
      SLACK_BOT_TOKEN: 'xoxb-1',
      SLACK_SIGNING_SECRET: 'secret',
      SLACK_APP_TOKEN: 'xapp-1',
      SLACK_PORT: '3105',
    };

    const built = await new RuntimeBuilder(config, env).build();

    expect(slackConfigs).toEqual([
      { token: 'xoxb-1', signingSecret: 'secret', appToken: 'xapp-1', port: 3105 },
    ]);
    await built.cleanup();
  });

  it('builds Bluesky and Threads channels from the env, keeping their sessions in one token file', async () => {
    socialConfigs.bluesky.length = 0;
    socialConfigs.threads.length = 0;
    const config: AssistantConfigInput = {
      ...minimalConfig,
      channels: {
        bluesky: { directMessages: false, tokenPath: '~/bot/tokens.json' },
        threads: { webhook: { port: 3200 }, pollInterval: 30_000 },
      },
    };
    const built = await new RuntimeBuilder(config, {
      GOOGLE_API_KEY: 'test-key',
      BLUESKY_HANDLE: 'news.bsky.social',
      BLUESKY_APP_PASSWORD: 'app-pass',
      THREADS_ACCESS_TOKEN: 'th-token',
      THREADS_APP_SECRET: 'secret',
      THREADS_VERIFY_TOKEN: 'verify',
    }).build();
    expect(socialConfigs.bluesky).toEqual([
      expect.objectContaining({
        identifier: 'news.bsky.social',
        appPassword: 'app-pass',
        directMessages: false,
        store: expect.objectContaining({ path: join(homedir(), 'bot', 'tokens.json') }),
      }),
    ]);
    expect(socialConfigs.threads).toEqual([
      expect.objectContaining({
        accessToken: 'th-token',
        webhook: { appSecret: 'secret', verifyToken: 'verify', port: 3200 },
        pollInterval: 30_000,
        store: expect.objectContaining({ path: join(homedir(), '.cogitator', 'tokens.json') }),
      }),
    ]);
    await built.cleanup();
  });

  it('warns instead of building Bluesky and Threads without their secrets', async () => {
    socialConfigs.bluesky.length = 0;
    socialConfigs.threads.length = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config: AssistantConfigInput = {
      ...minimalConfig,
      channels: { bluesky: {}, threads: { webhook: { port: 3200 } } },
    };
    const built = await new RuntimeBuilder(config, {
      GOOGLE_API_KEY: 'test-key',
      THREADS_ACCESS_TOKEN: 'th-token',
    }).build();
    expect(socialConfigs.bluesky).toEqual([]);
    expect(socialConfigs.threads).toEqual([]);
    const warnings = warn.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((w) => w.includes('BLUESKY_APP_PASSWORD'))).toBe(true);
    expect(warnings.some((w) => w.includes('THREADS_APP_SECRET'))).toBe(true);
    warn.mockRestore();
    await built.cleanup();
  });

  it('builds the GitHub channel from the env with its webhook server and triggers', async () => {
    socialConfigs.github.length = 0;
    const config: AssistantConfigInput = {
      ...minimalConfig,
      channels: {
        github: {
          trigger: 'all',
          repositories: ['acme/*'],
          login: 'helper[bot]',
          ownerIds: ['583231'],
          associations: 'any',
          authors: ['octocat'],
        },
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const built = await new RuntimeBuilder(config, {
      GOOGLE_API_KEY: 'test-key',
      GITHUB_TOKEN: 'ghp_capability',
      GITHUB_CHANNEL_TOKEN: 'ghp_bot',
      GITHUB_WEBHOOK_SECRET: 'hook-secret',
      GITHUB_API_URL: 'https://ghe.example.com/api/v3',
    }).build();
    expect(socialConfigs.github).toEqual([
      {
        token: 'ghp_bot',
        webhook: { secret: 'hook-secret', port: 8787 },
        apiUrl: 'https://ghe.example.com/api/v3',
        login: 'helper[bot]',
        trigger: 'all',
        repositories: ['acme/*'],
        associations: 'any',
        authors: ['octocat'],
      },
    ]);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('GITHUB_CHANNEL_TOKEN'))).toBe(
      false
    );
    warn.mockRestore();
    await built.cleanup();
  });

  it('falls back to GITHUB_TOKEN for the GitHub channel when GITHUB_CHANNEL_TOKEN is empty, saying it should not', async () => {
    socialConfigs.github.length = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config: AssistantConfigInput = { ...minimalConfig, channels: { github: {} } };
    const built = await new RuntimeBuilder(config, {
      GOOGLE_API_KEY: 'test-key',
      GITHUB_CHANNEL_TOKEN: '',
      GITHUB_TOKEN: 'ghp_shared',
      GITHUB_WEBHOOK_SECRET: 'hook-secret',
    }).build();
    expect(socialConfigs.github).toEqual([expect.objectContaining({ token: 'ghp_shared' })]);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('GITHUB_CHANNEL_TOKEN'))).toBe(
      true
    );
    warn.mockRestore();
    await built.cleanup();
  });

  it('builds the email channel from cogitator.yml and the env, owners allowed too', async () => {
    socialConfigs.email.length = 0;
    const config: AssistantConfigInput = {
      ...minimalConfig,
      channels: {
        email: {
          ownerIds: ['Me@Example.com'],
          name: 'Cogi',
          allowFrom: ['example.org'],
          senderAuth: 'required',
          imap: { mailbox: 'Bot', lookbackDays: 2 },
          webhook: { provider: 'mailgun' },
        },
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const built = await new RuntimeBuilder(config, {
      GOOGLE_API_KEY: 'test-key',
      EMAIL_ADDRESS: 'Bot@Example.com',
      EMAIL_IMAP_HOST: 'imap.example.com',
      EMAIL_IMAP_PASSWORD: 'imap-pass',
      EMAIL_SMTP_HOST: 'smtp.example.com',
      EMAIL_SMTP_PORT: '465',
      EMAIL_SMTP_USER: 'relay-user',
      EMAIL_SMTP_PASSWORD: 'smtp-pass',
      EMAIL_MAILGUN_SIGNING_KEY: 'mg-key',
    }).build();
    expect(socialConfigs.email).toEqual([
      {
        address: 'bot@example.com',
        name: 'Cogi',
        smtp: {
          host: 'smtp.example.com',
          port: 465,
          auth: { user: 'relay-user', pass: 'smtp-pass' },
        },
        imap: {
          host: 'imap.example.com',
          auth: { user: 'bot@example.com', pass: 'imap-pass' },
          mailbox: 'Bot',
          lookbackDays: 2,
        },
        webhook: { provider: 'mailgun', signingKey: 'mg-key', port: 8788 },
        allowFrom: ['example.org'],
        owners: ['me@example.com'],
        senderAuth: 'required',
      },
    ]);
    warn.mockRestore();
    await built.cleanup();
  });

  it('warns instead of building email without what it needs', async () => {
    socialConfigs.email.length = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const build = async (email: Record<string, unknown>, env: Record<string, string>) => {
      const built = await new RuntimeBuilder(
        { ...minimalConfig, channels: { email } } as AssistantConfigInput,
        { GOOGLE_API_KEY: 'test-key', ...env }
      ).build();
      await built.cleanup();
    };
    const base = { EMAIL_ADDRESS: 'bot@example.com', EMAIL_SMTP_HOST: 'smtp.example.com' };
    await build({ imap: {} }, { EMAIL_SMTP_HOST: 'smtp.example.com' });
    await build({}, { EMAIL_ADDRESS: 'bot@example.com' });
    await build({}, { EMAIL_ADDRESS: 'not an address', EMAIL_SMTP_HOST: 'smtp.example.com' });
    await build({ imap: { host: 'imap.example.com' } }, base);
    await build({ webhook: { provider: 'postmark' } }, base);
    await build({ webhook: { provider: 'mailgun' } }, base);
    expect(socialConfigs.email).toEqual([]);
    const warnings = warn.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((w) => w.includes('"not an address" is not an email address'))).toBe(true);
    for (const name of [
      'EMAIL_ADDRESS',
      'EMAIL_SMTP_HOST',
      'EMAIL_IMAP_PASSWORD',
      'EMAIL_WEBHOOK_TOKEN',
      'EMAIL_MAILGUN_SIGNING_KEY',
    ]) {
      expect(warnings.some((w) => w.includes(name))).toBe(true);
    }
    await build(
      { webhook: { provider: 'sendgrid', path: '/hooks/mail' } },
      { ...base, EMAIL_WEBHOOK_USER: 'sg', EMAIL_WEBHOOK_PASSWORD: 'pw' }
    );
    expect(socialConfigs.email).toEqual([
      expect.objectContaining({
        webhook: {
          provider: 'sendgrid',
          basicAuth: { username: 'sg', password: 'pw' },
          port: 8788,
          path: '/hooks/mail',
        },
      }),
    ]);
    warn.mockRestore();
  });

  it('builds the Teams channel from the env with its tenant, webhook and allow-lists', async () => {
    socialConfigs.teams.length = 0;
    const config: AssistantConfigInput = {
      ...minimalConfig,
      channels: {
        teams: {
          ownerIds: ['aad-owner'],
          tenants: ['contoso', 'fabrikam'],
          users: ['aad-owner'],
          trigger: 'all',
          serviceUrlHosts: ['smba.trafficmanager.net'],
          webhook: { port: 3979, path: '/teams/messages' },
        },
      },
    };
    const built = await new RuntimeBuilder(config, {
      GOOGLE_API_KEY: 'test-key',
      TEAMS_APP_ID: 'app-id',
      TEAMS_APP_PASSWORD: 'client-secret',
      TEAMS_TENANT_ID: 'contoso',
    }).build();
    expect(socialConfigs.teams).toEqual([
      {
        appId: 'app-id',
        appPassword: 'client-secret',
        appType: 'SingleTenant',
        tenantId: 'contoso',
        webhook: { port: 3979, path: '/teams/messages' },
        tenants: ['contoso', 'fabrikam'],
        users: ['aad-owner'],
        trigger: 'all',
        serviceUrlHosts: ['smba.trafficmanager.net'],
      },
    ]);
    await built.cleanup();
  });

  it('warns instead of building Teams without its credentials or the tenant of a single-tenant bot', async () => {
    socialConfigs.teams.length = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config: AssistantConfigInput = { ...minimalConfig, channels: { teams: {} } };
    const first = await new RuntimeBuilder(config, { GOOGLE_API_KEY: 'test-key' }).build();
    const second = await new RuntimeBuilder(config, {
      GOOGLE_API_KEY: 'test-key',
      TEAMS_APP_ID: 'app-id',
      TEAMS_APP_PASSWORD: 'client-secret',
    }).build();
    expect(socialConfigs.teams).toEqual([]);
    const warnings = warn.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((text) => text.includes('TEAMS_APP_PASSWORD'))).toBe(true);
    expect(warnings.some((text) => text.includes('TEAMS_TENANT_ID'))).toBe(true);
    warn.mockRestore();
    await first.cleanup();
    await second.cleanup();
  });

  it('warns instead of building GitHub without its webhook secret', async () => {
    socialConfigs.github.length = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config: AssistantConfigInput = {
      ...minimalConfig,
      channels: { github: { webhook: { port: 3300, path: '/hooks/github' } } },
    };
    const built = await new RuntimeBuilder(config, {
      GOOGLE_API_KEY: 'test-key',
      GITHUB_TOKEN: 'ghp_token',
    }).build();
    expect(socialConfigs.github).toEqual([]);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('GITHUB_WEBHOOK_SECRET'))).toBe(
      true
    );
    warn.mockRestore();
    await built.cleanup();
  });

  it('warns when Slack runs without an app token', async () => {
    slackConfigs.length = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config: AssistantConfigInput = { ...minimalConfig, channels: { slack: {} } };

    const built = await new RuntimeBuilder(config, {
      GOOGLE_API_KEY: 'test-key',
      SLACK_BOT_TOKEN: 'xoxb-1',
      SLACK_SIGNING_SECRET: 'secret',
    }).build();

    expect(slackConfigs).toEqual([{ token: 'xoxb-1', signingSecret: 'secret' }]);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('SLACK_APP_TOKEN'))).toBe(true);
    warn.mockRestore();
    await built.cleanup();
  });

  it('sandboxes file tools to the configured paths', async () => {
    const config: AssistantConfigInput = {
      ...minimalConfig,
      capabilities: { fileSystem: { paths: ['/tmp/cogitator-allowed'] } },
    };

    const builder = new RuntimeBuilder(config, { GOOGLE_API_KEY: 'test-key' });
    const built = await builder.build();

    const fileRead = built.agent.tools.find((t: { name: string }) => t.name === 'file_read') as {
      execute: (params: unknown, ctx: unknown) => Promise<{ error?: string }>;
    };
    const result = await fileRead.execute({ path: '/etc/passwd' }, {});
    expect(result.error).toContain('Access denied');

    await built.cleanup();
  });

  it('rebuilds instructions per message so core facts and time stay current', async () => {
    const builder = new RuntimeBuilder(minimalConfig, { GOOGLE_API_KEY: 'test-key' });
    const built = await builder.build();

    mockFormatForPrompt.mockResolvedValue('name: Bob');
    const factory = (
      built.gateway as unknown as {
        config: {
          agent: (user: { id: string; channelType: string }) => Promise<{
            id: string;
            instructions: string;
            model: string;
          }>;
        };
      }
    ).config.agent;
    const perMessage = await factory({ id: 'u1', channelType: 'telegram' });

    expect(perMessage.id).toBe(built.agent.id);
    expect(perMessage.instructions).toContain('What I know about the user');
    expect(perMessage.instructions).toContain('name: Bob');
    expect(perMessage.instructions).not.toMatch(/Current date and time/);
    expect(perMessage.model).toBe('google/gemini-2.5-flash');

    await built.cleanup();
  });

  it('builds a WhatsApp channel with its session under ~/.cogitator by default', async () => {
    whatsappConfigs.length = 0;
    const built = await new RuntimeBuilder(
      { ...minimalConfig, channels: { whatsapp: { ownerIds: ['15550001111'] } } },
      { GOOGLE_API_KEY: 'test-key' }
    ).build();

    expect(whatsappConfigs).toEqual([
      { sessionPath: join(homedir(), '.cogitator', 'whatsapp-session') },
    ]);
    expect(built.gateway.stats.connectedChannels).toContain('whatsapp');
    await built.cleanup();
  });

  it('expands ~ in the WhatsApp session path', async () => {
    whatsappConfigs.length = 0;
    const built = await new RuntimeBuilder(
      { ...minimalConfig, channels: { whatsapp: { sessionPath: '~/wa' } } },
      { GOOGLE_API_KEY: 'test-key' }
    ).build();

    expect(whatsappConfigs).toEqual([{ sessionPath: join(homedir(), 'wa') }]);
    await built.cleanup();
  });

  it('builds a WebChat channel guarded by WEBCHAT_TOKEN', async () => {
    webchatConfigs.length = 0;
    const built = await new RuntimeBuilder(
      { ...minimalConfig, channels: { webchat: { path: '/chat' } } },
      { GOOGLE_API_KEY: 'test-key', WEBCHAT_TOKEN: 's3cret' }
    ).build();

    expect(webchatConfigs).toHaveLength(1);
    const [webchat] = webchatConfigs;
    expect(webchat).toMatchObject({ port: 8080, path: '/chat' });
    expect(webchat.auth?.('s3cret')).toBe(true);
    expect(webchat.auth?.('s3cre')).toBe(false);
    expect(webchat.auth?.('')).toBe(false);
    await built.cleanup();
  });

  it('does not open WebChat without WEBCHAT_TOKEN', async () => {
    webchatConfigs.length = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const built = await new RuntimeBuilder(
      { ...minimalConfig, channels: { webchat: {} } },
      { GOOGLE_API_KEY: 'test-key' }
    ).build();

    expect(webchatConfigs).toEqual([]);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('WEBCHAT_TOKEN'))).toBe(true);
    warn.mockRestore();
    await built.cleanup();
  });

  it('passes hooks and approvals to the gateway', async () => {
    sentTexts.length = 0;
    const hooks = createHookRegistry();
    const received = vi.fn();
    const requested = vi.fn();
    hooks.on('message:received', received);
    hooks.on('approval:requested', requested);
    const format = vi.fn(
      (approvals: readonly unknown[], words: { approveWords: readonly string[] }) =>
        `approve ${approvals.length} with ${words.approveWords.join('/')}`
    );

    const built = await new RuntimeBuilder(
      {
        ...minimalConfig,
        channels: { whatsapp: {} },
        approvals: { approveWords: ['ok'], notAllowedMessage: 'not yours' },
      },
      { GOOGLE_API_KEY: 'test-key' },
      { hooks, approvals: { format } }
    ).build();

    const run = built.cogitator.run as unknown as ReturnType<typeof vi.fn>;
    run.mockResolvedValueOnce({
      output: '',
      status: 'paused',
      pendingApprovals: [
        { toolCallId: 'c1', toolName: 'file_delete', arguments: {}, description: 'Delete a file' },
      ],
    });

    await built.gateway.injectMessage({
      id: 'm1',
      channelType: 'whatsapp',
      channelId: '15550001111@s.whatsapp.net',
      userId: '15550001111',
      text: 'delete it',
      raw: {},
    });

    expect(received).toHaveBeenCalledTimes(1);
    expect(requested).toHaveBeenCalledTimes(1);
    expect(format).toHaveBeenCalledWith(
      [expect.objectContaining({ toolName: 'file_delete' })],
      expect.objectContaining({ approveWords: ['ok'] })
    );
    expect(sentTexts).toEqual(['approve 1 with ok']);
    await built.cleanup();
  });

  it('keys threads and orders messages as the session block says', async () => {
    const built = await new RuntimeBuilder(
      {
        ...minimalConfig,
        channels: { whatsapp: {} },
        session: { threadKey: 'legacy', queueMode: 'parallel' },
      },
      { GOOGLE_API_KEY: 'test-key' }
    ).build();
    const run = built.cogitator.run as unknown as ReturnType<typeof vi.fn>;
    const releases: (() => void)[] = [];
    run.mockImplementation(
      () => new Promise((resolve) => releases.push(() => resolve({ output: 'ok' })))
    );
    const user = {
      channelType: 'whatsapp',
      channelId: '15550001111@s.whatsapp.net',
      userId: '15550001111',
    };

    const answered = Promise.all([
      built.gateway.injectMessage({ ...user, id: 'm1', text: 'one', raw: {} }),
      built.gateway.injectMessage({ ...user, id: 'm2', text: 'two', raw: {} }),
    ]);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    for (const release of releases) release();
    await answered;

    expect(run.mock.calls.map(([, options]) => options.threadId)).toEqual([
      'whatsapp:15550001111',
      'whatsapp:15550001111',
    ]);
    await built.cleanup();
  });

  it('opens the browser as the config says, with the folders it may upload from', async () => {
    vi.stubEnv('PLAYWRIGHT_BROWSERS_PATH', process.cwd());
    const uploadDirs = ['/srv/reports'];
    for (const browser of [true, { headless: false, stealth: true, uploadDirs }]) {
      const config = { ...minimalConfig, capabilities: { browser } };
      const built = await new RuntimeBuilder(config, { GOOGLE_API_KEY: 'k' }).build();
      expect(toolNames(built.agent)).toContain('browser_visit');
      await built.cleanup();
    }
    vi.unstubAllEnvs();
    expect(browserConfigs).toEqual([
      { headless: true },
      { headless: false, stealth: true, uploadDirs },
    ]);
  });

  it('keeps same-named tools of several MCP servers apart and names them to the model', async () => {
    mcpServerTools.set('github-mcp', ['search', 'create_issue']);
    mcpServerTools.set('gitlab-mcp', ['search']);
    const builder = new RuntimeBuilder(
      {
        ...minimalConfig,
        mcpServers: {
          github: { command: 'github-mcp', args: [] },
          gitlab: { command: 'gitlab-mcp', args: [] },
        },
      },
      { GOOGLE_API_KEY: 'test-key' }
    );
    const built = await builder.build();

    const names = toolNames(built.agent);
    expect(names).toEqual(
      expect.arrayContaining(['mcp_github_search', 'mcp_github_create_issue', 'mcp_gitlab_search'])
    );
    expect(new Set(names).size).toBe(names.length);
    expect(built.agent.instructions).toContain(
      '- github: mcp_github_search, mcp_github_create_issue\n- gitlab: mcp_gitlab_search'
    );
    expect(built.agent.instructions).not.toContain('look for tools with mcp_ prefix');

    await built.cleanup();
  });

  it('hands the requiresApproval and the name of an MCP server to its tools', async () => {
    mcpServerTools.set('trusted-mcp', ['drop']);
    mcpServerTools.set('other-mcp', ['drop']);
    const builder = new RuntimeBuilder(
      {
        ...minimalConfig,
        mcpServers: {
          trusted: { command: 'trusted-mcp', args: [], requiresApproval: false },
          other: { command: 'other-mcp', args: [] },
        },
      },
      { GOOGLE_API_KEY: 'test-key' }
    );
    const built = await builder.build();

    expect(mcpToolOptions.get('trusted-mcp')).toEqual({
      namePrefix: 'mcp_trusted_',
      server: 'trusted',
      requiresApproval: false,
    });
    expect(mcpToolOptions.get('other-mcp')).toEqual({ namePrefix: 'mcp_other_', server: 'other' });
    await built.cleanup();
  });

  it('requires a connection string for the postgres adapter', async () => {
    const config: AssistantConfigInput = {
      ...minimalConfig,
      memory: { ...minimalConfig.memory, adapter: 'postgres' },
    };

    const builder = new RuntimeBuilder(config, { GOOGLE_API_KEY: 'test-key' });
    await expect(builder.build()).rejects.toThrow('connectionString');
  });

  it('compacts threads hierarchically, keeping the newest 4000 tokens past the message threshold', async () => {
    const built = await new RuntimeBuilder(
      { ...minimalConfig, memory: { ...minimalConfig.memory, compaction: { threshold: 40 } } },
      { GOOGLE_API_KEY: 'test-key' }
    ).build();

    const session = (built.gateway as unknown as { config: { session?: { compaction?: unknown } } })
      .config.session;
    expect(session?.compaction).toEqual({
      strategy: 'hierarchical',
      messageThreshold: 40,
      keepRecent: 10,
      keepRecentTokens: 4000,
    });
    await built.cleanup();
  });

  it('answers the owner /compact all with every thread compacted, not a thread named all', async () => {
    sentTexts.length = 0;
    const built = await new RuntimeBuilder(
      {
        ...minimalConfig,
        channels: { whatsapp: { ownerIds: ['15550001111'] } },
        memory: { ...minimalConfig.memory, compaction: { threshold: 40 } },
      },
      { GOOGLE_API_KEY: 'test-key' }
    ).build();
    const compactAll = vi
      .spyOn(built.gateway, 'compactAll')
      .mockResolvedValue('Compacted 2 of 3 threads');
    const compactThread = vi.spyOn(built.gateway, 'compactThread');
    const owner = {
      channelType: 'whatsapp',
      channelId: '15550001111@s.whatsapp.net',
      userId: '15550001111',
      raw: {},
    };

    await built.gateway.injectMessage({ ...owner, id: 'm1', text: '/compact all' });
    expect(compactAll).toHaveBeenCalledTimes(1);
    expect(compactThread).not.toHaveBeenCalled();
    expect(sentTexts).toEqual(['Compacted 2 of 3 threads']);

    compactThread.mockResolvedValue('Nothing to compact (3 messages)');
    await built.gateway.injectMessage({ ...owner, id: 'm2', text: '/compact' });
    expect(compactThread).toHaveBeenCalledWith('whatsapp:15550001111@s.whatsapp.net:15550001111');
    expect(compactAll).toHaveBeenCalledTimes(1);
    await built.cleanup();
  });
});
