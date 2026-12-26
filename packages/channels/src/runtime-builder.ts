import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  Tool,
  Channel,
  ChannelUser,
  GatewayMiddleware,
  GraphAdapter,
  HookRegistry,
  LLMProvidersConfig,
  MemoryAdapter,
} from '@cogitator-ai/types';
import {
  Agent,
  Cogitator,
  builtinTools,
  createMemoryTools,
  createSchedulerTools,
  createCapabilitiesTool,
  createDeviceTools,
  createSelfTools,
  loadCustomTools,
  parseModel,
  restrictFileTools,
  tool as createTool,
} from '@cogitator-ai/core';
import {
  SQLiteAdapter,
  SQLiteGraphAdapter,
  PostgresAdapter,
  PostgresGraphAdapter,
  CoreFactsStore,
  LLMEntityExtractor,
  createEmbeddingService,
  InMemoryEmbeddingAdapter,
  MemoryItems,
  isMemoryItemAdapter,
} from '@cogitator-ai/memory';
import type { LLMBackendMinimal, PostgresGraphAdapterConfig } from '@cogitator-ai/memory';
import type { EmbeddingServiceConfig } from '@cogitator-ai/types';
import { createSelfConfigTools } from './tools/self-config';
import { Gateway } from './gateway';
import { legacyThreadKey } from './thread-key';
import { channelsCron, getNextCronMs } from './cron';
import { HeartbeatScheduler } from './heartbeat';
import { SimpleTimerStore } from './simple-timer-store';
import { telegramChannel } from './channels/telegram';
import { discordChannel } from './channels/discord';
import { slackChannel } from './channels/slack';
import { terminalChannel } from './channels/terminal';
import { whatsappChannel } from './channels/whatsapp';
import { webchatChannel } from './channels/webchat';
import { blueskyChannel } from './channels/bluesky/channel';
import { threadsChannel } from './channels/threads/channel';
import { githubChannel } from './channels/github/channel';
import { emailChannel, type EmailWebhookConfig } from './channels/email/channel';
import { teamsChannel } from './channels/teams/channel';
import { isAddress } from './channels/email/address';
import { FileTokenStore } from './feeds/token-store';
import type { GatewayApprovalsConfig } from './approvals';
import { ownerCommands } from './middleware/owner-commands';
import { rateLimit } from './middleware/rate-limit';
import { autoExtract } from './middleware/auto-extract';
import { DmPolicyMiddleware } from './middleware/dm-policy';
import { expandHome } from './paths';
import type { EntityExtractor } from './middleware/auto-extract';
import { generateCapabilitiesDoc } from './capabilities';
import { MediaProcessor } from './media/media-processor';
import type { SttProvider } from './media/media-processor';
import { LocalWhisper } from './media/whisper-local';
import { createWhisperDownloadTool } from './media/whisper-tool';
import { GroqSttProvider, OpenAISttProvider } from './media/whisper-api';
import { DeepgramSttProvider } from './media/deepgram-stt';
import {
  AssistantConfigSchema,
  type AssistantConfigInput,
  type AssistantConfigOutput,
} from './assistant-config';

export type AssistantConfig = AssistantConfigOutput;

export interface BuiltRuntime {
  agent: Agent;
  cogitator: Cogitator;
  gateway: Gateway;
  scheduler: HeartbeatScheduler | null;
  cleanup: () => Promise<void>;
}

interface CleanupResources {
  browserSession?: { close(): Promise<void> };
  mcpClients: Array<{ close(): Promise<void> }>;
  pgPool?: { end(): Promise<void> };
}

interface MemoryBackends {
  memoryAdapter: MemoryAdapter & { disconnect(): Promise<unknown> };
  graphAdapter: (GraphAdapter & { close?: () => Promise<void> }) | null;
  coreFactsPath: string;
}

type PgPool = PostgresGraphAdapterConfig['pool'];

export interface RuntimeBuilderOpts {
  configPath?: string;
  configHelpers?: {
    parseYaml: (s: string) => unknown;
    stringifyYaml: (o: unknown) => string;
    validateConfig: (o: unknown) => unknown;
  };
  /**
   * Invoked when the assistant needs to restart (config change, `/restart`).
   * Defaults to exiting the process with code 78, which `cogitator up` treats as a restart request.
   */
  onRestart?: () => void;
  /** Lifecycle hooks of the assistant's gateway (messages, runs, sessions, approvals) */
  hooks?: HookRegistry;
  /**
   * How runs paused for tool approval are put to the chat. Merged over the config's
   * `approvals` block; use it for what YAML cannot hold, such as a custom `format`.
   */
  approvals?: GatewayApprovalsConfig;
}

export const RESTART_EXIT_CODE = 78;

/**
 * Tokens of the newest conversation a compacted chat thread keeps verbatim: one chapter of the
 * `hierarchical` strategy, some 10 to 30 messenger turns, so the latest exchange (a tool call with
 * its result included) stays word for word while each run's prompt stays small
 */
const CHANNEL_KEEP_RECENT_TOKENS = 4000;

const MODULE_NOT_FOUND_CODES = new Set(['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND']);

function isModuleNotFound(err: unknown, specifier: string): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return !!code && MODULE_NOT_FOUND_CODES.has(code) && err.message.includes(specifier);
}

/** What the runtime uses of an `MCPClient` of `@cogitator-ai/mcp`, which is loaded on demand */
interface MCPClientHandle {
  getTools(options?: {
    namePrefix?: string;
    requiresApproval?: boolean;
    server?: string;
  }): Promise<Tool[]>;
  close(): Promise<void>;
}

type AssistantChannelConfig = AssistantConfig['channels'][keyof AssistantConfig['channels']];

function channelOwner(cfg: AssistantChannelConfig): string | undefined {
  return cfg && 'ownerIds' in cfg ? cfg.ownerIds?.[0] : undefined;
}

function tokenMatcher(expected: string): (token: string) => boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const expectedDigest = digest(expected);
  return (token) => timingSafeEqual(digest(token), expectedDigest);
}

function localIsoDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export class RuntimeBuilder {
  private readonly config: AssistantConfig;
  /** The tools each connected MCP server added, by server name, as the model sees them */
  private readonly mcpToolNames = new Map<string, string[]>();

  /**
   * `config` is validated and completed with the schema's defaults here, so
   * a config built in code needs only the fields it sets.
   */
  constructor(
    config: AssistantConfigInput,
    private env: Record<string, string | undefined>,
    private opts?: RuntimeBuilderOpts
  ) {
    this.config = AssistantConfigSchema.parse(config);
  }

  async build(): Promise<BuiltRuntime> {
    const cogitator = this.buildCogitator();
    const cleanupResources: CleanupResources = { mcpClients: [] };

    const { memoryAdapter, graphAdapter, coreFactsPath } =
      await this.buildMemoryBackends(cleanupResources);
    cogitator.memory = memoryAdapter;

    const coreFacts = new CoreFactsStore({ path: coreFactsPath });
    await coreFacts.initialize();

    const tools: Tool[] = [];

    if (this.config.capabilities.webSearch) {
      const hasSearchKey =
        this.env.TAVILY_API_KEY || this.env.BRAVE_API_KEY || this.env.SERPER_API_KEY;
      if (hasSearchKey) {
        const found = builtinTools.find((t) => t.name === 'web_search');
        if (found) tools.push(found);
      }
    }

    const fsCfg = this.config.capabilities.fileSystem;
    if (fsCfg) {
      const fileTools = builtinTools.filter((t) => t.name.startsWith('file_'));
      tools.push(...restrictFileTools(fileTools, this.resolveFileSystemRoots()));
    }

    if (this.config.capabilities.github) {
      const found = builtinTools.find((t) => t.name === 'github_api');
      if (found) tools.push(found);
    }

    tools.push(...builtinTools.filter((t) => t.name === 'calculator' || t.name === 'datetime'));

    if (graphAdapter) {
      tools.push(
        ...createMemoryTools({
          graphAdapter,
          coreFacts,
          agentId: this.config.name,
          memory: memoryAdapter,
          ...(isMemoryItemAdapter(memoryAdapter) && {
            items: new MemoryItems({ adapter: memoryAdapter }),
          }),
        })
      );
    }

    let timerStore: SimpleTimerStore | null = null;
    if (this.config.capabilities.scheduler) {
      timerStore = new SimpleTimerStore({
        persistPath: join(homedir(), '.cogitator', 'timers.json'),
        resolveCronFiresAt: (cron, timezone) => getNextCronMs(cron, Date.now(), timezone),
      });
      const [firstChannelName, firstChannel] = Object.entries(this.config.channels).find(
        ([, value]) => value !== undefined
      ) ?? [undefined, undefined];
      tools.push(
        ...createSchedulerTools({
          store: timerStore,
          defaultChannel: firstChannelName ?? 'system',
          defaultUserId: channelOwner(firstChannel),
          cron: channelsCron,
        })
      );
    }

    if (this.config.capabilities.deviceTools) {
      tools.push(...createDeviceTools());
    }

    const ownerIds = this.collectOwnerIds();
    const isOwner = (caller: { userId?: string; channelType?: string }): boolean =>
      caller.channelType === 'terminal' ||
      (!!caller.channelType && !!caller.userId && ownerIds[caller.channelType] === caller.userId);

    if (this.config.capabilities.selfConfig && this.opts?.configPath && this.opts.configHelpers) {
      tools.push(
        ...createSelfConfigTools({
          configPath: this.opts.configPath,
          ...this.opts.configHelpers,
          authorize: isOwner,
          onConfigUpdated: () => {
            console.log(`[${this.config.name}] Config updated, restarting...`);
            this.requestRestart();
          },
        })
      );
    }

    const toolsDir = this.resolveToolsDir();
    if (this.config.capabilities.selfTools) {
      const customTools = await loadCustomTools(toolsDir);
      if (customTools.length > 0) {
        tools.push(...customTools);
        console.log(`[${this.config.name}] Loaded ${customTools.length} custom tool(s)`);
      }

      tools.push(...createSelfTools({ toolsDir }));
    }

    const whisper = new LocalWhisper();
    const sttProvider = this.buildSttProvider();
    if (!sttProvider) {
      tools.push(createWhisperDownloadTool(whisper));
    }

    const visionChecker = await this.buildVisionChecker();
    const mediaProcessor = new MediaProcessor(whisper, visionChecker, sttProvider);

    await this.wireBrowser(tools, cleanupResources);
    await this.wireRAG(tools);
    await this.wireMCPServers(tools, cleanupResources);

    const channels = this.buildChannels();

    const capDoc = generateCapabilitiesDoc({
      tools: tools.map((t) => ({ name: t.name, description: t.description })),
      channels: channels.map((c) => c.type),
    });
    tools.push(createCapabilitiesTool(capDoc));

    const agent = new Agent({
      id: this.config.name,
      name: this.config.name,
      model: this.fullModelId,
      instructions: this.buildInstructions(await coreFacts.formatForPrompt()),
      tools,
      maxIterations: 15,
    });

    const modelOverrides = new Map<string, string>();
    let globalModel = this.fullModelId;

    const agentForUser = async (user: ChannelUser): Promise<Agent> => {
      const model =
        modelOverrides.get(`${user.channelType}:${user.id}`) ??
        modelOverrides.get(user.id) ??
        globalModel;
      const instructions = this.buildInstructions(await coreFacts.formatForPrompt());
      return new Agent({ ...agent.config, id: agent.id, model, instructions });
    };

    const middleware: GatewayMiddleware[] = [];
    let gatewayRef: Gateway | null = null;
    let dmPolicyMiddleware: DmPolicyMiddleware | null = null;

    if (this.config.security) {
      dmPolicyMiddleware = new DmPolicyMiddleware({
        mode: this.config.security.dmPolicy,
        allowlist: this.config.security.allowlist,
        groupPolicy: this.config.security.groupPolicy,
        groupAllowlist: this.config.security.groupAllowlist,
        storePath: this.config.security.storePath,
        ownerIds,
      });
      middleware.push(dmPolicyMiddleware);
    }

    if (Object.keys(ownerIds).length > 0) {
      middleware.push(
        ownerCommands({
          ownerIds,
          authorizedUserIds: this.config.security?.commandAccess?.authorized,
          publicCommands: this.config.security?.commandAccess?.publicCommands,
          onStatus: () => {
            if (!gatewayRef) return 'Gateway is not running';
            const stats = gatewayRef.stats;
            return [
              `Assistant: ${this.config.name}`,
              `Model: ${globalModel}`,
              `Uptime: ${formatDuration(stats.uptime)}`,
              `Sessions: ${stats.activeSessions} active / ${stats.totalSessions} total`,
              `Messages today: ${stats.messagesToday}`,
              `Channels: ${stats.connectedChannels.join(', ')}`,
            ].join('\n');
          },
          onSessions: () => {
            const sessions = gatewayRef?.getSessions() ?? [];
            if (sessions.length === 0) return 'No sessions yet';
            return sessions
              .slice(0, 20)
              .map(
                (s) =>
                  `${s.active ? '●' : '○'} ${s.threadId}${s.userName ? ` (${s.userName})` : ''} — ${s.messageCount} msg, ${formatDuration(Date.now() - s.lastActiveAt)} ago`
              )
              .join('\n');
          },
          onUsers: () => {
            const owners = Object.entries(ownerIds).map(([type, id]) => `${type}:${id} (owner)`);
            const approved = dmPolicyMiddleware
              ? dmPolicyMiddleware
                  .getApprovedUsers()
                  .filter((key) => !owners.some((o) => o.startsWith(`${key} `)))
              : [];
            return [...owners, ...approved].join('\n') || 'No users';
          },
          onCompact: async (target, threadId) => {
            if (!gatewayRef) return 'Gateway is not running';
            if (target === 'all') return gatewayRef.compactAll();
            return gatewayRef.compactThread(target === 'current' ? threadId : target);
          },
          onModel: (model, forUser) => {
            const fullModel = model.includes('/') ? model : `${this.config.llm.provider}/${model}`;
            if (forUser) {
              const key = forUser.replace(/^@/, '');
              modelOverrides.set(key, fullModel);
              return `Model for ${key} set to: ${fullModel}`;
            }
            globalModel = fullModel;
            return `Model set to: ${fullModel}`;
          },
          onRestart: async () => {
            setTimeout(() => this.requestRestart(), 500);
          },
        })
      );
    }

    if (this.config.rateLimit) {
      middleware.push(rateLimit({ maxPerMinute: this.config.rateLimit.maxPerMinute }));
    }

    if (this.config.memory.autoExtract !== false && graphAdapter) {
      const extractorBackend = this.createExtractorBackend(cogitator);
      const llmExtractor = new LLMEntityExtractor(extractorBackend);
      const extractor: EntityExtractor = {
        async extract(text: string) {
          const result = await llmExtractor.extract(text);
          return {
            entities: result.entities.map((e) => ({
              name: e.name,
              type: e.type,
              confidence: e.confidence,
              description: e.description,
            })),
            relations: result.relations.map((r) => ({
              from: r.sourceEntity,
              to: r.targetEntity,
              type: r.type,
              confidence: r.confidence,
            })),
          };
        },
      };
      middleware.push(
        autoExtract({
          extractor,
          graphAdapter,
          agentId: this.config.name,
          coreFacts,
        })
      );
    }

    const streamConfig = {
      flushInterval: this.config.stream?.flushInterval ?? 600,
      minChunkSize: this.config.stream?.minChunkSize ?? 30,
    };

    const gateway = new Gateway({
      agent: agentForUser,
      cogitator,
      channels,
      brief: () => this.currentTime(new Date()),
      middleware,
      memory: memoryAdapter,
      mediaProcessor,
      stream: streamConfig,
      ...(this.opts?.hooks ? { hooks: this.opts.hooks } : {}),
      ...(this.config.approvals || this.opts?.approvals
        ? { approvals: { ...this.config.approvals, ...this.opts?.approvals } }
        : {}),
      ...(this.config.session?.queueMode && { queueMode: this.config.session.queueMode }),
      session: {
        ...(this.config.session?.threadKey === 'legacy' && { threadKey: legacyThreadKey }),
        ...(this.config.memory.compaction && {
          compaction: {
            strategy: 'hierarchical',
            messageThreshold: this.config.memory.compaction.threshold,
            keepRecent: 10,
            keepRecentTokens: CHANNEL_KEEP_RECENT_TOKENS,
          },
        }),
      },
      onError: (err, msg) => {
        console.error(`[${this.config.name}] Error for ${msg.userId}:`, err.message);
      },
    });
    gatewayRef = gateway;

    const scheduler = this.buildScheduler(timerStore, gateway);
    if (scheduler) scheduler.start();

    const cleanup = async () => {
      if (scheduler) scheduler.stop();
      await gateway.stop();
      await coreFacts.close();
      if (graphAdapter?.close) await graphAdapter.close();
      await memoryAdapter.disconnect();
      if (cleanupResources.pgPool) await cleanupResources.pgPool.end().catch(() => {});
      if (cleanupResources.browserSession) {
        await cleanupResources.browserSession.close().catch(() => {});
      }
      for (const client of cleanupResources.mcpClients) {
        await client.close().catch(() => {});
      }
      await cogitator.close();
    };

    return { agent, cogitator, gateway, scheduler, cleanup };
  }

  private requestRestart(): void {
    if (this.opts?.onRestart) {
      this.opts.onRestart();
      return;
    }
    process.exit(RESTART_EXIT_CODE);
  }

  private collectOwnerIds(): Record<string, string> {
    const ownerIds: Record<string, string> = {};
    for (const [channel, cfg] of Object.entries(this.config.channels)) {
      const owner = channelOwner(cfg);
      if (owner) ownerIds[channel] = owner;
    }
    return ownerIds;
  }

  private resolveFileSystemRoots(): string[] {
    const fsCfg = this.config.capabilities.fileSystem;
    const paths = fsCfg?.paths.length ? fsCfg.paths : [homedir()];
    return paths.map(expandHome);
  }

  private async buildMemoryBackends(resources: CleanupResources): Promise<MemoryBackends> {
    const memory = this.config.memory;
    const sqlitePath = expandHome(memory.path ?? '~/.cogitator/memory.db');
    const useGraph = memory.knowledgeGraph !== false;

    if (memory.adapter === 'postgres') {
      const connectionString =
        memory.connectionString ?? this.env.DATABASE_URL ?? this.env.POSTGRES_URL;
      if (!connectionString) {
        throw new Error(
          'memory.adapter "postgres" requires memory.connectionString or DATABASE_URL in env'
        );
      }

      const memoryAdapter = new PostgresAdapter({ provider: 'postgres', connectionString });
      const connected = await memoryAdapter.connect();
      if (!connected.success) {
        throw new Error(`Failed to connect to Postgres: ${connected.error}`);
      }

      let graphAdapter: PostgresGraphAdapter | null = null;
      if (useGraph) {
        const pg = (await import('pg' as string)) as {
          Pool?: new (config: { connectionString: string }) => PgPool;
          default?: { Pool: new (config: { connectionString: string }) => PgPool };
        };
        const Pool = pg.Pool ?? pg.default?.Pool;
        if (!Pool) throw new Error('The "pg" package does not export Pool');
        const pool = new Pool({ connectionString });
        resources.pgPool = pool;
        graphAdapter = new PostgresGraphAdapter({ pool });
        await graphAdapter.initialize();
      }

      return { memoryAdapter, graphAdapter, coreFactsPath: sqlitePath };
    }

    const memoryAdapter = new SQLiteAdapter({ provider: 'sqlite', path: sqlitePath });
    const connected = await memoryAdapter.connect();
    if (connected && !connected.success) {
      throw new Error(`Failed to open SQLite memory at ${sqlitePath}: ${connected.error}`);
    }

    let graphAdapter: SQLiteGraphAdapter | null = null;
    if (useGraph) {
      graphAdapter = new SQLiteGraphAdapter({ path: sqlitePath });
      await graphAdapter.initialize();
    }

    return { memoryAdapter, graphAdapter, coreFactsPath: sqlitePath };
  }

  private createExtractorBackend(cogitator: Cogitator): LLMBackendMinimal {
    const llmBackend = cogitator.getLLMBackend(this.fullModelId);
    const modelName = parseModel(this.fullModelId).model;
    return {
      async chat(options: {
        messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
        responseFormat?: { type: 'json_object' };
      }) {
        const response = await llmBackend.chat({
          model: modelName,
          messages: options.messages.map((m) => ({
            role: m.role,
            content: m.content,
          })),
          responseFormat: options.responseFormat,
        });
        return { content: response.content ?? '' };
      },
    };
  }

  private async wireBrowser(tools: Tool[], resources: CleanupResources): Promise<void> {
    if (!this.config.capabilities.browser) return;

    const browserCfg = this.config.capabilities.browser;
    const headless = typeof browserCfg === 'object' ? (browserCfg.headless ?? true) : true;
    const stealth = typeof browserCfg === 'object' ? (browserCfg.stealth ?? false) : false;
    const uploadDirs = typeof browserCfg === 'object' ? browserCfg.uploadDirs : undefined;

    try {
      const { BrowserSession, browserTools } = await import('@cogitator-ai/browser' as string);

      await this.ensurePlaywright();

      const session = new BrowserSession({
        headless,
        ...(stealth ? { stealth: true } : {}),
        ...(uploadDirs ? { uploadDirs } : {}),
      });
      tools.push(...browserTools(session));

      const { z } = await import('zod');
      tools.push(
        createTool({
          name: 'browser_search',
          description:
            'Search the web and return results text. This is the preferred way to search.',
          parameters: z.object({
            query: z.string().describe('Search query'),
          }),
          execute: async ({ query }) => {
            await session.ensureStarted();
            const page = session.page;
            const encoded = encodeURIComponent(query);
            await page.goto(`https://html.duckduckgo.com/html/?q=${encoded}`, {
              waitUntil: 'domcontentloaded',
            });
            const text = await page.innerText('body');
            return { query, results: text.slice(0, 4000) };
          },
        }),
        createTool({
          name: 'browser_visit',
          description:
            'Visit a URL and return the page text content. Use for reading articles, docs, etc.',
          parameters: z.object({
            url: z.string().describe('Full URL to visit'),
          }),
          execute: async ({ url }) => {
            await session.ensureStarted();
            const page = session.page;
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
            const title = await page.title();
            const text = await page.innerText('body');
            return { url, title, content: text.slice(0, 6000) };
          },
        })
      );

      resources.browserSession = session;
    } catch (err) {
      console.warn(
        '[RuntimeBuilder] Browser capability failed:',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private async ensurePlaywright(): Promise<void> {
    if (existsSync(this.playwrightCacheDir())) return;

    console.log('[RuntimeBuilder] Installing Playwright chromium...');
    const { execSync } = await import('node:child_process');
    execSync('npx playwright install chromium', { stdio: 'inherit' });
  }

  private playwrightCacheDir(): string {
    if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
    switch (process.platform) {
      case 'darwin':
        return join(homedir(), 'Library', 'Caches', 'ms-playwright');
      case 'win32':
        return join(
          process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
          'ms-playwright'
        );
      default:
        return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ms-playwright');
    }
  }

  private async wireRAG(tools: Tool[]): Promise<void> {
    if (!this.config.capabilities.rag) return;

    try {
      const { RAGPipelineBuilder, TextLoader, ragTools } = await import(
        '@cogitator-ai/rag' as string
      );

      const embeddingConfig = this.resolveEmbeddingConfig();
      if (!embeddingConfig) {
        console.warn(
          '[RuntimeBuilder] RAG requires embedding configuration for the active provider'
        );
        return;
      }

      const embeddingService = createEmbeddingService(embeddingConfig);
      const embeddingAdapter = new InMemoryEmbeddingAdapter();

      const pipeline = new RAGPipelineBuilder()
        .withLoader(new TextLoader())
        .withEmbeddingService(embeddingService)
        .withEmbeddingAdapter(embeddingAdapter)
        .withConfig({ chunking: { strategy: 'recursive', chunkSize: 512, chunkOverlap: 50 } })
        .build();

      for (const rawPath of this.config.capabilities.rag.paths) {
        const resolved = expandHome(rawPath);
        await pipeline.ingest(resolved).catch((err: Error) => {
          console.warn(`[RuntimeBuilder] Failed to ingest RAG path "${rawPath}":`, err.message);
        });
      }

      const [searchTool, ingestTool] = ragTools(pipeline);
      tools.push(
        createTool({
          name: searchTool.name,
          description: searchTool.description,
          parameters: searchTool.parameters,
          execute: searchTool.execute,
        }),
        createTool({
          name: ingestTool.name,
          description: ingestTool.description,
          parameters: ingestTool.parameters,
          execute: ingestTool.execute,
        })
      );
    } catch (err) {
      if (isModuleNotFound(err, '@cogitator-ai/rag')) {
        console.warn('[RuntimeBuilder] RAG capability requires @cogitator-ai/rag package');
        return;
      }
      console.warn(
        '[RuntimeBuilder] RAG capability failed:',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  /**
   * Connects the configured MCP servers and adds their tools as `mcp_<server>_<tool>`, so tools
   * of several servers with the same name (two `search` tools) stay apart. A tool whose name is
   * already taken is left out with a warning instead of replacing the other one.
   */
  private async wireMCPServers(tools: Tool[], resources: CleanupResources): Promise<void> {
    this.mcpToolNames.clear();
    if (!this.config.mcpServers) return;

    try {
      const { MCPClient } = await import('@cogitator-ai/mcp' as string);

      for (const [name, serverConfig] of Object.entries(this.config.mcpServers)) {
        try {
          const client: MCPClientHandle = await MCPClient.connect({
            transport: 'stdio',
            command: serverConfig.command,
            args: serverConfig.args,
            env: serverConfig.env,
          });
          resources.mcpClients.push(client);
          const serverTools = await client.getTools({
            namePrefix: `mcp_${name}_`,
            server: name,
            ...(serverConfig.requiresApproval !== undefined && {
              requiresApproval: serverConfig.requiresApproval,
            }),
          });
          const added: string[] = [];
          for (const serverTool of serverTools) {
            if (tools.some((existing) => existing.name === serverTool.name)) {
              console.warn(
                `[RuntimeBuilder] MCP server "${name}" has a tool named "${serverTool.name}" like another tool; it is left out`
              );
              continue;
            }
            tools.push(serverTool);
            added.push(serverTool.name);
          }
          this.mcpToolNames.set(name, added);
        } catch (err) {
          console.warn(
            `[RuntimeBuilder] Failed to connect MCP server "${name}":`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
    } catch (err) {
      if (isModuleNotFound(err, '@cogitator-ai/mcp')) {
        console.warn('[RuntimeBuilder] MCP servers require @cogitator-ai/mcp package');
        return;
      }
      console.warn(
        '[RuntimeBuilder] MCP setup failed:',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private resolveEmbeddingConfig(): EmbeddingServiceConfig | null {
    const { provider } = this.config.llm;

    if (provider === 'google') {
      const apiKey = this.env.GOOGLE_API_KEY ?? this.env.GEMINI_API_KEY;
      if (!apiKey) return null;
      return { provider: 'google', apiKey };
    }

    if (provider === 'openai') {
      const apiKey = this.env.OPENAI_API_KEY;
      if (!apiKey) return null;
      return { provider: 'openai', apiKey };
    }

    if (provider === 'ollama') {
      return {
        provider: 'ollama',
        baseUrl: this.env.OLLAMA_URL ?? 'http://localhost:11434',
      };
    }

    if (provider === 'anthropic') {
      const apiKey = this.env.OPENAI_API_KEY;
      if (apiKey) return { provider: 'openai', apiKey };
      console.warn(
        '[RuntimeBuilder] Anthropic has no embedding API; set OPENAI_API_KEY for RAG embeddings'
      );
      return null;
    }

    return null;
  }

  private get fullModelId(): string {
    const { provider, model } = this.config.llm;
    if (model.includes('/')) return model;
    return `${provider}/${model}`;
  }

  private buildCogitator(): Cogitator {
    const { provider } = this.config.llm;
    const providers: LLMProvidersConfig = {};

    if (provider === 'google') {
      providers.google = { apiKey: this.env.GOOGLE_API_KEY ?? this.env.GEMINI_API_KEY ?? '' };
    } else if (provider === 'openai') {
      providers.openai = { apiKey: this.env.OPENAI_API_KEY ?? '' };
    } else if (provider === 'anthropic') {
      providers.anthropic = { apiKey: this.env.ANTHROPIC_API_KEY ?? '' };
    } else if (provider === 'ollama') {
      providers.ollama = {
        baseUrl: this.env.OLLAMA_URL ?? 'http://localhost:11434',
        apiKey: this.env.OLLAMA_API_KEY,
      };
    }

    return new Cogitator({
      llm: {
        defaultModel: this.fullModelId,
        providers,
      },
    });
  }

  private buildChannels(): Channel[] {
    const channels: Channel[] = [];

    const ownerName = /assistant for (\w+)/i.exec(this.config.personality)?.[1] ?? undefined;
    channels.push(terminalChannel({ userName: ownerName }));

    if (this.config.channels.telegram) {
      const token = this.env.TG_TOKEN ?? this.env.TELEGRAM_TOKEN;
      if (token) {
        channels.push(telegramChannel({ token }));
      } else {
        console.warn('[RuntimeBuilder] Telegram configured but TG_TOKEN not found in env');
      }
    }

    if (this.config.channels.discord) {
      const token = this.env.DISCORD_TOKEN;
      if (token) {
        channels.push(discordChannel({ token }));
      } else {
        console.warn('[RuntimeBuilder] Discord configured but DISCORD_TOKEN not found in env');
      }
    }

    if (this.config.channels.slack) {
      const token = this.env.SLACK_BOT_TOKEN;
      const signingSecret = this.env.SLACK_SIGNING_SECRET;
      const appToken = this.env.SLACK_APP_TOKEN;
      const port = this.env.SLACK_PORT ? Number(this.env.SLACK_PORT) : undefined;
      if (token && signingSecret) {
        if (!appToken) {
          console.warn(
            `[RuntimeBuilder] SLACK_APP_TOKEN not found in env: Slack runs in HTTP mode on port ${port ?? 3000} and needs a public Request URL. Set SLACK_APP_TOKEN for Socket Mode.`
          );
        }
        channels.push(
          slackChannel({
            token,
            signingSecret,
            ...(appToken && { appToken }),
            ...(port !== undefined && Number.isInteger(port) && port > 0 && { port }),
          })
        );
      } else {
        console.warn(
          '[RuntimeBuilder] Slack configured but SLACK_BOT_TOKEN/SLACK_SIGNING_SECRET not found in env'
        );
      }
    }

    const whatsapp = this.config.channels.whatsapp;
    if (whatsapp) {
      channels.push(
        whatsappChannel({
          sessionPath: expandHome(
            whatsapp.sessionPath ?? join(homedir(), '.cogitator', 'whatsapp-session')
          ),
        })
      );
    }

    const webchat = this.config.channels.webchat;
    if (webchat) {
      const token = this.env.WEBCHAT_TOKEN;
      if (token) {
        channels.push(
          webchatChannel({
            port: webchat.port,
            ...(webchat.path && { path: webchat.path }),
            auth: tokenMatcher(token),
          })
        );
      } else {
        console.warn(
          '[RuntimeBuilder] WebChat configured but WEBCHAT_TOKEN not found in env; clients authenticate with ?token=<WEBCHAT_TOKEN>'
        );
      }
    }

    const tokenStore = (path: string | undefined) =>
      new FileTokenStore({
        path: expandHome(path ?? join(homedir(), '.cogitator', 'tokens.json')),
      });

    const bluesky = this.config.channels.bluesky;
    if (bluesky) {
      const identifier = this.env.BLUESKY_HANDLE;
      const appPassword = this.env.BLUESKY_APP_PASSWORD;
      if (identifier && appPassword) {
        channels.push(
          blueskyChannel({
            identifier,
            appPassword,
            ...(this.env.BLUESKY_SERVICE && { service: this.env.BLUESKY_SERVICE }),
            store: tokenStore(bluesky.tokenPath),
            ...(bluesky.posts !== undefined && { posts: bluesky.posts }),
            ...(bluesky.directMessages !== undefined && { directMessages: bluesky.directMessages }),
            ...(bluesky.pollInterval !== undefined && { pollInterval: bluesky.pollInterval }),
          })
        );
      } else {
        console.warn(
          '[RuntimeBuilder] Bluesky configured but BLUESKY_HANDLE/BLUESKY_APP_PASSWORD not found in env'
        );
      }
    }

    const threads = this.config.channels.threads;
    if (threads) {
      const accessToken = this.env.THREADS_ACCESS_TOKEN;
      const appSecret = this.env.THREADS_APP_SECRET;
      const verifyToken = this.env.THREADS_VERIFY_TOKEN;
      if (!accessToken) {
        console.warn(
          '[RuntimeBuilder] Threads configured but THREADS_ACCESS_TOKEN not found in env'
        );
      } else if (threads.webhook && !(appSecret && verifyToken)) {
        console.warn(
          '[RuntimeBuilder] Threads webhooks configured but THREADS_APP_SECRET/THREADS_VERIFY_TOKEN not found in env'
        );
      } else {
        channels.push(
          threadsChannel({
            accessToken,
            store: tokenStore(threads.tokenPath),
            ...(threads.webhook &&
              appSecret &&
              verifyToken && {
                webhook: {
                  appSecret,
                  verifyToken,
                  port: threads.webhook.port,
                  ...(threads.webhook.path && { path: threads.webhook.path }),
                },
              }),
            ...(threads.pollInterval !== undefined && { pollInterval: threads.pollInterval }),
          })
        );
      }
    }

    const github = this.config.channels.github;
    if (github) {
      const channelToken = this.env.GITHUB_CHANNEL_TOKEN?.trim() || undefined;
      const token = channelToken ?? (this.env.GITHUB_TOKEN?.trim() || undefined);
      const secret = this.env.GITHUB_WEBHOOK_SECRET;
      if (token && secret) {
        if (!channelToken) {
          console.warn(
            '[RuntimeBuilder] GitHub channel uses GITHUB_TOKEN: set GITHUB_CHANNEL_TOKEN to a token of a separate bot account, scoped to the repositories it answers in. With your own token the bot posts as you and takes your comments for its own'
          );
        }
        channels.push(
          githubChannel({
            token,
            webhook: {
              secret,
              port: github.webhook.port,
              ...(github.webhook.path && { path: github.webhook.path }),
            },
            ...(this.env.GITHUB_API_URL && { apiUrl: this.env.GITHUB_API_URL }),
            ...(github.login && { login: github.login }),
            ...(github.trigger && { trigger: github.trigger }),
            ...(github.repositories && { repositories: github.repositories }),
            ...(github.associations && { associations: github.associations }),
            ...(github.authors && { authors: github.authors }),
            ...(github.allowBots !== undefined && { allowBots: github.allowBots }),
            ...(github.stream !== undefined && { stream: github.stream }),
          })
        );
      } else {
        console.warn(
          '[RuntimeBuilder] GitHub configured but GITHUB_CHANNEL_TOKEN (or GITHUB_TOKEN) and GITHUB_WEBHOOK_SECRET not found in env'
        );
      }
    }

    const email = this.config.channels.email;
    if (email) {
      const built = this.buildEmailChannel(email);
      if (built) channels.push(built);
    }

    const teams = this.config.channels.teams;
    if (teams) {
      const env = (name: string) => this.env[name]?.trim() || undefined;
      const appId = env('TEAMS_APP_ID');
      const appPassword = env('TEAMS_APP_PASSWORD');
      const tenantId = teams.tenantId ?? env('TEAMS_TENANT_ID');
      const appType = teams.appType ?? 'SingleTenant';
      if (appType === 'UserAssignedMSI') {
        console.warn(
          '[RuntimeBuilder] Teams with a UserAssignedMSI app needs a tokenProvider: create teamsChannel() in code'
        );
      } else if (!appId || !appPassword) {
        console.warn(
          '[RuntimeBuilder] Teams configured but TEAMS_APP_ID and TEAMS_APP_PASSWORD not found in env'
        );
      } else if (appType === 'SingleTenant' && !tenantId) {
        console.warn(
          '[RuntimeBuilder] Teams configured but TEAMS_TENANT_ID (or channels.teams.tenantId) not found: a single-tenant bot gets its token from its own tenant'
        );
      } else {
        channels.push(
          teamsChannel({
            appId,
            appPassword,
            appType,
            ...(tenantId && { tenantId }),
            webhook: {
              port: teams.webhook.port,
              ...(teams.webhook.path && { path: teams.webhook.path }),
            },
            ...(teams.tenants && { tenants: teams.tenants }),
            ...(teams.users && { users: teams.users }),
            ...(teams.trigger && { trigger: teams.trigger }),
            ...(teams.serviceUrlHosts && { serviceUrlHosts: teams.serviceUrlHosts }),
          })
        );
      }
    }

    return channels;
  }

  /**
   * The email channel of `cogitator.yml`, its secrets and, where the file leaves them out,
   * hosts and ports from the env: `EMAIL_ADDRESS`, `EMAIL_IMAP_HOST`, `EMAIL_IMAP_PORT`,
   * `EMAIL_IMAP_USER`, `EMAIL_IMAP_PASSWORD`, `EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT`,
   * `EMAIL_SMTP_USER`, `EMAIL_SMTP_PASSWORD`, `EMAIL_MAILGUN_SIGNING_KEY`, `EMAIL_WEBHOOK_TOKEN`,
   * `EMAIL_WEBHOOK_USER` and `EMAIL_WEBHOOK_PASSWORD`. Warns and builds nothing when something
   * it needs is missing.
   */
  private buildEmailChannel(
    email: NonNullable<AssistantConfig['channels']['email']>
  ): Channel | undefined {
    const env = (name: string) => this.env[name]?.trim() || undefined;
    const port = (name: string) => {
      const value = Number(env(name));
      return Number.isInteger(value) && value > 0 ? value : undefined;
    };
    const missing = (what: string) => {
      console.warn(`[RuntimeBuilder] Email configured but ${what} not found in env`);
      return undefined;
    };
    const address = email.address ?? env('EMAIL_ADDRESS')?.toLowerCase();
    if (!address) return missing('EMAIL_ADDRESS (or channels.email.address)');
    if (!isAddress(address)) {
      console.warn(
        `[RuntimeBuilder] Email configured but EMAIL_ADDRESS "${address}" is not an email address`
      );
      return undefined;
    }

    const smtpHost = email.smtp?.host ?? env('EMAIL_SMTP_HOST');
    const smtpPassword = env('EMAIL_SMTP_PASSWORD');
    if (!smtpHost) return missing('EMAIL_SMTP_HOST (or channels.email.smtp.host)');
    const smtpPort = email.smtp?.port ?? port('EMAIL_SMTP_PORT');

    const imapWanted = email.imap !== undefined || !!env('EMAIL_IMAP_HOST');
    const imapHost = email.imap?.host ?? env('EMAIL_IMAP_HOST');
    const imapPassword = env('EMAIL_IMAP_PASSWORD');
    if (imapWanted && !imapHost) return missing('EMAIL_IMAP_HOST (or channels.email.imap.host)');
    if (imapWanted && !imapPassword) return missing('EMAIL_IMAP_PASSWORD');
    const imapPort = email.imap?.port ?? port('EMAIL_IMAP_PORT');

    let webhook: EmailWebhookConfig | undefined;
    if (email.webhook) {
      const server = {
        port: email.webhook.port,
        ...(email.webhook.path && { path: email.webhook.path }),
      };
      if (email.webhook.provider === 'mailgun') {
        const signingKey = env('EMAIL_MAILGUN_SIGNING_KEY');
        if (!signingKey) return missing('EMAIL_MAILGUN_SIGNING_KEY');
        webhook = { provider: 'mailgun', signingKey, ...server };
      } else {
        const token = env('EMAIL_WEBHOOK_TOKEN');
        const username = env('EMAIL_WEBHOOK_USER');
        const password = env('EMAIL_WEBHOOK_PASSWORD');
        if (!token && !(username && password)) {
          return missing('EMAIL_WEBHOOK_TOKEN (or EMAIL_WEBHOOK_USER and EMAIL_WEBHOOK_PASSWORD)');
        }
        webhook = {
          provider: email.webhook.provider,
          ...(token && { token }),
          ...(username && password && { basicAuth: { username, password } }),
          ...server,
        };
      }
    }
    return emailChannel({
      address,
      ...(email.name && { name: email.name }),
      ...(email.aliases && { aliases: email.aliases }),
      smtp: {
        host: smtpHost,
        ...(smtpPort !== undefined && { port: smtpPort }),
        ...(email.smtp?.secure !== undefined && { secure: email.smtp.secure }),
        ...(smtpPassword && {
          auth: { user: env('EMAIL_SMTP_USER') ?? address, pass: smtpPassword },
        }),
      },
      ...(imapWanted &&
        imapHost &&
        imapPassword && {
          imap: {
            host: imapHost,
            ...(imapPort !== undefined && { port: imapPort }),
            ...(email.imap?.secure !== undefined && { secure: email.imap.secure }),
            auth: { user: env('EMAIL_IMAP_USER') ?? address, pass: imapPassword },
            ...(email.imap?.mailbox && { mailbox: email.imap.mailbox }),
            ...(email.imap?.pollInterval !== undefined && {
              pollInterval: email.imap.pollInterval,
            }),
            ...(email.imap?.lookbackDays !== undefined && {
              lookbackDays: email.imap.lookbackDays,
            }),
          },
        }),
      ...(webhook && { webhook }),
      ...(email.allowFrom && { allowFrom: email.allowFrom }),
      ...(email.ownerIds && { owners: email.ownerIds }),
      ...(email.senderAuth && { senderAuth: email.senderAuth }),
      ...(email.trustedAuthservIds && { trustedAuthservIds: email.trustedAuthservIds }),
      ...(email.subject && { subject: email.subject }),
    });
  }

  private buildScheduler(
    timerStore: SimpleTimerStore | null,
    gateway: Gateway
  ): HeartbeatScheduler | null {
    if (!timerStore) return null;

    return new HeartbeatScheduler(timerStore, {
      onFire: async (msg) => {
        await gateway.injectMessage(msg);
      },
      pollInterval: 30_000,
      onError: (err, entry) => {
        console.error(
          `[${this.config.name}] Scheduler error${entry ? ` for ${entry.id}` : ''}:`,
          err.message
        );
      },
    });
  }

  /** The current date and time for a run, sent with its input rather than in the instructions */
  private currentTime(now: Date): string {
    const dateStr = now.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
    const timeStr = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    return `Current date and time: ${dateStr}, ${timeStr} (${localIsoDate(now)}).`;
  }

  private buildInstructions(coreFactsText: string): string {
    let instructions = this.config.personality;

    if (coreFactsText) {
      instructions += `\n\n## What I know about the user\n${coreFactsText}`;
    }

    instructions += `\n\nIMPORTANT: Use your tools when relevant. Don't guess answers when tools can provide accurate data.`;

    if (this.config.capabilities.fileSystem) {
      const paths = this.resolveFileSystemRoots();
      instructions += `\nYou have filesystem access. Allowed paths: ${paths.join(', ')}. Use file_read, file_write, file_list tools. Always use absolute paths.`;
    }

    if (this.config.capabilities.browser) {
      instructions += `\n\n## Browser
You control a real browser. Key tools:
- browser_search(query) — web search, returns page text. Best for finding information.
- browser_visit(url) — visit any URL and get page content. Best for reading articles, checking sites, monitoring.
- browser_navigate, browser_click, browser_type, browser_get_text etc. — for complex interactions (filling forms, clicking buttons, multi-step workflows).
Respond based ONLY on extracted text. NEVER hallucinate content.`;
    }

    if (this.config.capabilities.scheduler) {
      instructions += `\n\n## Scheduling
You have a schedule_task tool for reminders, recurring actions, and deferred tasks.

When to use — IMMEDIATELY call schedule_task when the user:
- Says "remind me", "напомни", "in 10 minutes", "later", "through X time"
- Asks to schedule, set a timer, or defer something
- Says "every day at 9am", "each morning", "weekly"

Examples:
- "Remind me to check Slack in 5 min" → schedule_task({description: "Check Slack", delay: "5m"})
- "Every morning at 9" → schedule_task({description: "Morning briefing", cron: "0 9 * * *"})
- "At 3pm today" → schedule_task({description: "...", at: "<today, YYYY-MM-DD>T15:00:00"}), today taken from the current date and time sent with the message

The channel and userId are filled automatically from the current conversation — do NOT pass them manually.
When the task fires, you will execute it — describe what to DO, not just what to say.
IMPORTANT: Do not just say "I'll remind you" — you MUST call schedule_task for it to work.`;
    }

    instructions += `\nIf the user asks what you can do, use lookup_capabilities to check your available tools.`;

    if (this.config.capabilities.selfConfig) {
      instructions += `\n\n## Self-Configuration
You can read and modify your own configuration using config_read and config_update. After updating config, you will automatically restart with the new settings.
You also have env_check and env_set tools to manage environment variables (.env file).

When the user asks to switch LLM provider or model:
1. Use env_check to verify required keys are set
2. If missing, tell the user what's needed and offer to set it via env_set if they provide the key
3. Then use config_update to change llm.provider and llm.model

Required env vars per provider:
- google: GOOGLE_API_KEY
- openai: OPENAI_API_KEY
- anthropic: ANTHROPIC_API_KEY
- ollama (local): none
- ollama (cloud): OLLAMA_URL=https://ollama.com, OLLAMA_API_KEY

Other env vars: GITHUB_TOKEN (for the GitHub capability), GITHUB_CHANNEL_TOKEN and GITHUB_WEBHOOK_SECRET (GitHub channel), TEAMS_APP_ID, TEAMS_APP_PASSWORD and TEAMS_TENANT_ID (Microsoft Teams), TG_TOKEN, DISCORD_TOKEN, SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET, SLACK_APP_TOKEN (Slack Socket Mode), WEBCHAT_TOKEN (WebChat).`;
    }

    if (this.config.capabilities.selfTools) {
      instructions += `\nYou can create custom tools using create_tool. Write JavaScript ESM code with a default export containing name, description, parameters (JSON Schema), and an async execute function. You have full Node.js access (fetch, fs, child_process, etc.). After creating a tool, ALWAYS use test_tool to verify it works. If test fails, use create_tool again with fixed code. Use list_custom_tools to see existing tools and delete_tool to remove them. Custom tools are available after restart.`;
    }

    const mcpServers = [...this.mcpToolNames].filter(([, names]) => names.length > 0);
    if (mcpServers.length > 0) {
      const lines = mcpServers.map(([server, names]) => `- ${server}: ${names.join(', ')}`);
      instructions += `\nYou have MCP (Model Context Protocol) servers connected. Their tools, by server:\n${lines.join('\n')}`;
    }

    instructions += `\n\n## Media
You can receive images and voice messages from users.
- Images are automatically analyzed if your model supports vision.
- Voice messages require a speech recognition model. If it's not downloaded yet, suggest using download_stt_model tool (~75MB, works offline).`;

    return instructions;
  }

  private buildSttProvider(): SttProvider | null {
    if (this.env.DEEPGRAM_API_KEY) {
      return new DeepgramSttProvider({ apiKey: this.env.DEEPGRAM_API_KEY });
    }
    if (this.env.GROQ_API_KEY) {
      return new GroqSttProvider({ apiKey: this.env.GROQ_API_KEY });
    }
    if (this.env.OPENAI_API_KEY) {
      return new OpenAISttProvider({ apiKey: this.env.OPENAI_API_KEY });
    }
    return null;
  }

  private async buildVisionChecker(): Promise<(modelId: string) => boolean> {
    try {
      const models = (await import('@cogitator-ai/models' as string)) as {
        getModel: (id: string) => { capabilities?: { supportsVision?: boolean } } | null;
        initializeModels: () => Promise<unknown>;
      };
      await models.initializeModels().catch(() => {});
      return (modelId: string) => {
        const model = models.getModel(modelId);
        return model?.capabilities?.supportsVision ?? true;
      };
    } catch {
      return () => true;
    }
  }

  private resolveToolsDir(): string {
    const cfg = this.config.capabilities.selfTools;
    if (typeof cfg === 'object' && cfg.path) {
      return expandHome(cfg.path);
    }
    return join(homedir(), '.cogitator', 'tools');
  }
}
