import { z } from 'zod';
import { isFlyAppName, isFlyOrgSlug, isOllamaModelName, RoutineSchema } from '@cogitator-ai/types';

export const OLLAMA_LOCAL_URL = 'http://localhost:11434';
export const OLLAMA_CLOUD_URL = 'https://ollama.com';

export const LLMProviderSchema = z.enum([
  'ollama',
  'openai',
  'anthropic',
  'google',
  'azure',
  'bedrock',
  'vllm',
  'mistral',
  'groq',
  'together',
  'deepseek',
  'openrouter',
]);

const ProviderHeadersSchema = z.record(
  z.string(),
  z.string().refine((value) => !/[\r\n]/.test(value), {
    message: 'A header value cannot contain a line break',
  })
);

export const OpenAICompatibleServerSchema = z.enum([
  'openai',
  'generic',
  'vllm',
  'ollama',
  'lmstudio',
  'llamacpp',
  'groq',
  'together',
  'deepseek',
  'mistral',
  'openrouter',
]);

const ReasoningEffortSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export const OpenAICompatibleProfileSchema = z.union([
  OpenAICompatibleServerSchema,
  z.object({
    server: OpenAICompatibleServerSchema.optional(),
    maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
    streamUsage: z.boolean().optional(),
    reasoningEffort: z.union([z.boolean(), z.array(ReasoningEffortSchema)]).optional(),
  }),
]);

export const ProvidersConfigSchema = z.object({
  ollama: z
    .object({
      baseUrl: z.string().optional(),
      apiKey: z.string().optional(),
      headers: ProviderHeadersSchema.optional(),
    })
    .transform(({ baseUrl, apiKey, headers }) => ({
      baseUrl: baseUrl ?? (apiKey ? OLLAMA_CLOUD_URL : OLLAMA_LOCAL_URL),
      ...(apiKey ? { apiKey } : {}),
      ...(headers ? { headers } : {}),
    }))
    .optional(),
  openai: z
    .object({
      apiKey: z.string(),
      baseUrl: z.string().optional(),
      api: z.enum(['responses', 'chat-completions']).optional(),
      profile: OpenAICompatibleProfileSchema.optional(),
      headers: ProviderHeadersSchema.optional(),
    })
    .optional(),
  anthropic: z
    .object({
      apiKey: z.string(),
      baseUrl: z.string().optional(),
      headers: ProviderHeadersSchema.optional(),
    })
    .optional(),
  google: z
    .object({
      apiKey: z.string(),
      baseUrl: z.string().optional(),
      headers: ProviderHeadersSchema.optional(),
    })
    .optional(),
  azure: z
    .object({
      apiKey: z.string(),
      endpoint: z.string(),
      apiVersion: z.string().optional(),
      deployment: z.string().optional(),
      model: z.string().optional(),
    })
    .optional(),
  bedrock: z
    .object({
      region: z.string().optional(),
      accessKeyId: z.string().optional(),
      secretAccessKey: z.string().optional(),
      sessionToken: z.string().optional(),
      profile: z.string().optional(),
      endpoint: z.string().optional(),
    })
    .optional(),
  vllm: z
    .object({
      baseUrl: z.string(),
      profile: OpenAICompatibleProfileSchema.optional(),
      headers: ProviderHeadersSchema.optional(),
    })
    .optional(),
  mistral: z.object({ apiKey: z.string() }).optional(),
  groq: z.object({ apiKey: z.string() }).optional(),
  together: z.object({ apiKey: z.string() }).optional(),
  deepseek: z.object({ apiKey: z.string() }).optional(),
  openrouter: z
    .object({
      apiKey: z.string(),
      baseUrl: z.string().optional(),
      headers: ProviderHeadersSchema.optional(),
    })
    .optional(),
});

export const LLMRetryConfigSchema = z.union([
  z.literal(false),
  z.object({
    maxRetries: z.number().int().nonnegative().optional(),
    baseDelay: z.number().nonnegative().optional(),
    maxDelay: z.number().nonnegative().optional(),
    maxRetryAfter: z.number().nonnegative().optional(),
    requestTimeout: z.number().positive().optional(),
  }),
]);

export const ModelCircuitBreakerConfigSchema = z.object({
  failureThreshold: z.number().int().positive().optional(),
  resetTimeout: z.number().nonnegative().optional(),
  halfOpenRequests: z.number().int().positive().optional(),
});

const PriceSchema = z.number().nonnegative();

export const ModelPriceSchema = z.object({
  input: PriceSchema,
  output: PriceSchema,
  inputCached: PriceSchema.optional(),
  inputCacheWrite: PriceSchema.optional(),
  inputCacheWrite1h: PriceSchema.optional(),
});

export const LLMConfigSchema = z.object({
  defaultProvider: LLMProviderSchema.optional(),
  defaultModel: z.string().optional(),
  providers: ProvidersConfigSchema.optional(),
  retry: LLMRetryConfigSchema.optional(),
  pricing: z.record(z.string(), ModelPriceSchema).optional(),
  promptCache: z
    .union([
      z.literal(false),
      z.object({ ttl: z.enum(['5m', '1h']).optional(), conversation: z.boolean().optional() }),
    ])
    .optional(),
  modelCircuitBreaker: ModelCircuitBreakerConfigSchema.optional(),
  modelAliases: z.record(z.string(), z.string().min(1)).optional(),
  plugins: z.record(z.string(), z.unknown()).optional(),
});

export const LimitsConfigSchema = z.object({
  maxConcurrentRuns: z.number().int().positive().optional(),
  defaultTimeout: z.number().positive().optional(),
  maxTokensPerRun: z.number().int().positive().optional(),
  maxToolResultLength: z.number().int().positive().optional(),
  onExceeded: z.enum(['throw', 'interrupt']).optional(),
});

export const MemoryProviderSchema = z.enum([
  'memory',
  'redis',
  'postgres',
  'sqlite',
  'mongodb',
  'qdrant',
]);

export const ContextStrategySchema = z.enum(['recent', 'relevant', 'hybrid']);

export const EntityTypeSchema = z.enum([
  'person',
  'organization',
  'location',
  'concept',
  'event',
  'object',
  'custom',
]);

const TimeZoneSchema = z.string().refine(
  (zone) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  },
  { message: 'an IANA time zone, such as Europe/Lisbon' }
);

export const ContextBuilderConfigSchema = z.object({
  maxTokens: z.number().positive().optional(),
  reserveTokens: z.number().positive().optional(),
  strategy: ContextStrategySchema.optional(),
  includeSystemPrompt: z.boolean().optional(),
  includeFacts: z.boolean().optional(),
  includeSemanticContext: z.boolean().optional(),
  includeGraphContext: z.boolean().optional(),
  timeZone: TimeZoneSchema.optional(),
  graphContextOptions: z
    .object({
      maxNodes: z.number().positive().optional(),
      maxEdges: z.number().positive().optional(),
      maxDepth: z.number().positive().optional(),
      includeInferred: z.boolean().optional(),
      entityTypes: z.array(EntityTypeSchema).optional(),
    })
    .optional(),
  partitions: z
    .partialRecord(
      z.enum([
        'system',
        'pinned',
        'index',
        'summaries',
        'facts',
        'recall',
        'brief',
        'recent',
        'final',
      ]),
      z.object({ share: z.number().min(0).max(1).optional(), required: z.boolean().optional() })
    )
    .optional(),
});

const EmbeddingDimensionsSchema = z.number().int().positive();

export const EmbeddingConfigSchema = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('openai'),
    apiKey: z.string(),
    model: z.string().optional(),
    baseUrl: z.string().optional(),
    dimensions: EmbeddingDimensionsSchema.optional(),
  }),
  z.object({
    provider: z.literal('ollama'),
    model: z.string().optional(),
    baseUrl: z.string().optional(),
    dimensions: EmbeddingDimensionsSchema.optional(),
    headers: ProviderHeadersSchema.optional(),
  }),
  z.object({
    provider: z.literal('google'),
    apiKey: z.string(),
    model: z.string().optional(),
    baseUrl: z.string().optional(),
    dimensions: EmbeddingDimensionsSchema.optional(),
  }),
]);

/**
 * `memory.compaction`: compaction of a run's thread after the run. The `beforeCompact` and
 * `afterCompact` hooks are functions, so they are set in code, not in YAML.
 */
export const MemoryCompactionConfigSchema = z.object({
  at: z.number().gt(0).max(1).optional(),
  keepRecent: z.number().int().nonnegative().optional(),
  keepRecentTokens: z.number().int().nonnegative().optional(),
  chapterTokens: z.number().int().positive().optional(),
  chapterConcurrency: z.number().int().positive().optional(),
  chaptersPerArc: z.number().int().positive().optional(),
  arcsPerSaga: z.number().int().positive().optional(),
  summaryModel: z.string().min(1).optional(),
  summaryPrompt: z.string().optional(),
});

/**
 * `memory.extraction`: memory items extracted from a run's conversation after the run. The
 * `afterExtract` hook is a function, so it is set in code, not in YAML.
 */
export const MemoryExtractionConfigSchema = z.object({
  model: z.string().min(1).optional(),
  prompt: z.string().optional(),
  windowTokens: z.number().int().positive().optional(),
  activationConfidence: z.number().min(0).max(1).optional(),
  mode: z.enum(['apply', 'shadow']).optional(),
  scope: z.enum(['user', 'agent', 'thread']).optional(),
  timeZone: TimeZoneSchema.optional(),
});

export const MemoryFilesConfigSchema = z.object({
  scope: z.enum(['user', 'agent', 'thread']).optional(),
  readOnly: z.boolean().optional(),
  indexChars: z.number().int().positive().optional(),
});

export const MemoryBriefConfigSchema = z.object({
  model: z.string().min(1).optional(),
  maxCards: z.number().int().min(1).max(4).optional(),
  timeoutMs: z.number().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  prompt: z.string().optional(),
});

export const MemoryObservationsConfigSchema = z.object({
  model: z.string().min(1).optional(),
  maxEntities: z.number().int().positive().optional(),
  minItems: z.number().int().positive().optional(),
  prompt: z.string().optional(),
});

/**
 * `memory.consolidation` as config files set it: its `afterConsolidate` hook is a function, so
 * it is set in code, not in YAML.
 */
export const MemoryConsolidationConfigSchema = z.object({
  model: z.string().min(1).optional(),
  everyRuns: z.number().int().positive().optional(),
  afterCompaction: z.boolean().optional(),
  maxChanges: z.number().int().min(0).optional(),
  maxSubjects: z.number().int().positive().optional(),
  playbook: z.union([z.enum(['apply', 'shadow']), z.literal(false)]).optional(),
  showPlaybook: z.boolean().optional(),
  prompt: z.string().optional(),
});

export const MemoryConfigSchema = z.object({
  adapter: MemoryProviderSchema.optional(),
  inMemory: z
    .object({
      maxEntries: z.number().positive().optional(),
    })
    .optional(),
  redis: z
    .object({
      url: z.string().optional(),
      host: z.string().optional(),
      port: z.number().positive().optional(),
      cluster: z
        .object({
          nodes: z.array(z.object({ host: z.string(), port: z.number() })),
          scaleReads: z.enum(['master', 'slave', 'all']).optional(),
        })
        .optional(),
      keyPrefix: z.string().optional(),
      ttl: z.number().positive().optional(),
      password: z.string().optional(),
    })
    .optional(),
  postgres: z
    .object({
      connectionString: z.string(),
      schema: z.string().optional(),
      poolSize: z.number().positive().optional(),
      dimensions: z.number().int().positive().optional(),
    })
    .optional(),
  sqlite: z
    .object({
      path: z.string(),
      walMode: z.boolean().optional(),
    })
    .optional(),
  mongodb: z
    .object({
      uri: z.string(),
      database: z.string().optional(),
      collectionPrefix: z.string().optional(),
    })
    .optional(),
  qdrant: z
    .object({
      url: z.string().optional(),
      apiKey: z.string().optional(),
      collection: z.string().optional(),
      dimensions: z.number().positive(),
    })
    .optional(),
  embedding: EmbeddingConfigSchema.optional(),
  contextBuilder: ContextBuilderConfigSchema.optional(),
  compaction: MemoryCompactionConfigSchema.optional(),
  extraction: MemoryExtractionConfigSchema.optional(),
  files: MemoryFilesConfigSchema.optional(),
  brief: MemoryBriefConfigSchema.optional(),
  observations: MemoryObservationsConfigSchema.optional(),
  consolidation: MemoryConsolidationConfigSchema.optional(),
});

export const SandboxTypeSchema = z.enum(['docker', 'native', 'wasm', 'os']);

export const OsSandboxPolicySchema = z.object({
  enabled: z.boolean().optional(),
  failIfUnavailable: z.boolean().optional(),
  autoAllow: z.boolean().optional(),
  allowUnsandboxed: z.boolean().optional(),
  excludedCommands: z.array(z.string()).optional(),
  ignoreViolations: z.record(z.string(), z.array(z.string())).optional(),
  filesystem: z
    .object({
      allowWrite: z.array(z.string()).optional(),
      denyWrite: z.array(z.string()).optional(),
      denyRead: z.array(z.string()).optional(),
      allowRead: z.array(z.string()).optional(),
      disabled: z.boolean().optional(),
    })
    .optional(),
  network: z
    .object({
      allowedDomains: z.array(z.string()).optional(),
      deniedDomains: z.array(z.string()).optional(),
      strictAllowlist: z.boolean().optional(),
      allowLocalBinding: z.boolean().optional(),
      allowUnixSockets: z.array(z.string()).optional(),
      allowAllUnixSockets: z.boolean().optional(),
    })
    .optional(),
  credentials: z
    .object({
      envVars: z.array(z.string()).optional(),
      files: z.array(z.string()).optional(),
    })
    .optional(),
  bwrapPath: z.string().optional(),
  socatPath: z.string().optional(),
});

export const SandboxResourcesSchema = z.object({
  memory: z.string().optional(),
  cpuShares: z.number().optional(),
  cpus: z.number().optional(),
  pidsLimit: z.number().positive().optional(),
});

export const SandboxNetworkSchema = z.object({
  mode: z.enum(['none', 'bridge', 'host']).optional(),
  allowedHosts: z.array(z.string()).optional(),
  dns: z.array(z.string()).optional(),
});

export const SandboxMountSchema = z.object({
  source: z.string(),
  target: z.string(),
  readOnly: z.boolean().optional(),
});

export const SandboxDefaultsSchema = z.object({
  type: SandboxTypeSchema.optional(),
  image: z.string().optional(),
  resources: SandboxResourcesSchema.optional(),
  network: SandboxNetworkSchema.optional(),
  mounts: z.array(SandboxMountSchema).optional(),
  timeout: z.number().positive().optional(),
  workdir: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  user: z.string().optional(),
  wasmModule: z.string().optional(),
  wasmFunction: z.string().optional(),
  wasi: z.boolean().optional(),
  os: OsSandboxPolicySchema.optional(),
});

export const SandboxPoolSchema = z.object({
  maxSize: z.number().positive().optional(),
  idleTimeoutMs: z.number().positive().optional(),
  reuseContainers: z.boolean().optional(),
});

export const SandboxDockerSchema = z.object({
  socketPath: z.string().optional(),
  host: z.string().optional(),
  port: z.number().positive().optional(),
});

export const SandboxWasmSchema = z.object({
  wasmModule: z.string().optional(),
  memoryPages: z.number().positive().optional(),
  functionName: z.string().optional(),
  wasi: z.boolean().optional(),
  cacheSize: z.number().positive().optional(),
});

export const SandboxConfigSchema = z.object({
  defaults: SandboxDefaultsSchema.optional(),
  pool: SandboxPoolSchema.optional(),
  docker: SandboxDockerSchema.optional(),
  wasm: SandboxWasmSchema.optional(),
  allowNativeFallback: z.boolean().optional(),
});

export const ReflectionConfigSchema = z.object({
  enabled: z.boolean(),
  reflectAfterToolCall: z.boolean().optional(),
  reflectAfterError: z.boolean().optional(),
  reflectAtEnd: z.boolean().optional(),
  storeInsights: z.boolean().optional(),
  maxInsightsPerAgent: z.number().positive().optional(),
  minConfidenceToStore: z.number().min(0).max(1).optional(),
  useSmallModelForReflection: z.boolean().optional(),
  reflectionModel: z.string().optional(),
});

export const HarmCategorySchema = z.enum([
  'violence',
  'hate',
  'sexual',
  'self-harm',
  'illegal',
  'privacy',
  'misinformation',
  'manipulation',
]);

export const SeveritySchema = z.enum(['low', 'medium', 'high']);

export const FilterLayerSchema = z.enum(['input', 'output', 'tool']);

export const ConstitutionalPrincipleSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  category: z.enum(['ethics', 'safety', 'privacy', 'legal', 'custom']),
  critiquePrompt: z.string(),
  revisionPrompt: z.string(),
  harmCategories: z.array(HarmCategorySchema).optional(),
  severity: SeveritySchema,
  appliesTo: z.array(FilterLayerSchema).optional(),
});

export const ConstitutionSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  principles: z.array(ConstitutionalPrincipleSchema),
  customizable: z.boolean(),
  strictMode: z.boolean(),
});

export const GuardrailConfigSchema = z.object({
  enabled: z.boolean().optional(),
  constitution: ConstitutionSchema.optional(),
  model: z.string().optional(),
  filterInput: z.boolean().optional(),
  filterOutput: z.boolean().optional(),
  filterToolCalls: z.boolean().optional(),
  filterToolResults: z.boolean().optional(),
  enableCritiqueRevision: z.boolean().optional(),
  maxRevisionIterations: z.number().positive().optional(),
  revisionConfidenceThreshold: z.number().min(0).max(1).optional(),
  thresholds: z.partialRecord(HarmCategorySchema, SeveritySchema).optional(),
  strictMode: z.boolean().optional(),
  logViolations: z.boolean().optional(),
});

export const BudgetConfigSchema = z.object({
  maxCostPerRun: z.number().positive().optional(),
  maxCostPerHour: z.number().positive().optional(),
  maxCostPerDay: z.number().positive().optional(),
  warningThreshold: z.number().min(0).max(1).optional(),
});

export const CostRoutingConfigSchema = z.object({
  enabled: z.boolean(),
  autoSelectModel: z.boolean().optional(),
  preferLocal: z.boolean().optional(),
  minCapabilityMatch: z.number().min(0).max(1).optional(),
  budget: BudgetConfigSchema.optional(),
  trackCosts: z.boolean().optional(),
  ollamaUrl: z.string().optional(),
});

export const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error', 'silent']);

export const LoggingConfigSchema = z.object({
  level: LogLevelSchema.optional(),
  format: z.enum(['json', 'pretty']).optional(),
  destination: z.enum(['console', 'file']).optional(),
  filePath: z.string().optional(),
});

export const KnowledgeGraphExtractionConfigSchema = z.object({
  enabled: z.boolean(),
  extractOnMessage: z.boolean().optional(),
  extractOnFact: z.boolean().optional(),
  minConfidence: z.number().min(0).max(1).optional(),
  batchSize: z.number().positive().optional(),
});

export const KnowledgeGraphInferenceConfigSchema = z.object({
  enabled: z.boolean(),
  autoMaterialize: z.boolean().optional(),
  defaultRules: z.boolean().optional(),
});

export const KnowledgeGraphContextConfigSchema = z.object({
  maxNodes: z.number().positive().optional(),
  maxEdges: z.number().positive().optional(),
  maxDepth: z.number().positive().optional(),
  includeInferred: z.boolean().optional(),
});

export const KnowledgeGraphConfigSchema = z.object({
  extraction: KnowledgeGraphExtractionConfigSchema.optional(),
  inference: KnowledgeGraphInferenceConfigSchema.optional(),
  context: KnowledgeGraphContextConfigSchema.optional(),
});

export const ABTestingConfigSchema = z.object({
  defaultConfidenceLevel: z.number().min(0).max(1).optional(),
  defaultMinSampleSize: z.number().positive().optional(),
  defaultMaxDuration: z.number().positive().optional(),
  autoDeployWinner: z.boolean().optional(),
});

export const MonitoringConfigSchema = z.object({
  windowSize: z.number().positive().optional(),
  scoreDropThreshold: z.number().min(0).max(1).optional(),
  latencySpikeThreshold: z.number().positive().optional(),
  errorRateThreshold: z.number().min(0).max(1).optional(),
  enableAutoRollback: z.boolean().optional(),
  rollbackCooldown: z.number().positive().optional(),
});

export const AutoOptimizationConfigSchema = z.object({
  enabled: z.boolean().optional(),
  triggerAfterRuns: z.number().positive().optional(),
  minRunsForOptimization: z.number().positive().optional(),
  requireABTest: z.boolean().optional(),
  maxOptimizationsPerDay: z.number().positive().optional(),
});

export const PromptOptimizationConfigSchema = z.object({
  enabled: z.boolean(),
  capturePrompts: z.boolean().optional(),
  promptRetentionDays: z.number().positive().optional(),
  abTesting: ABTestingConfigSchema.optional(),
  monitoring: MonitoringConfigSchema.optional(),
  autoOptimization: AutoOptimizationConfigSchema.optional(),
});

export const InjectionActionSchema = z.enum(['block', 'warn', 'log']);
export const InjectionClassifierSchema = z.enum(['local', 'llm']);

const RegExpPatternSchema = z.union([
  z.instanceof(RegExp),
  z
    .string()
    .min(1)
    .refine(
      (source) => {
        try {
          new RegExp(source);
          return true;
        } catch {
          return false;
        }
      },
      { message: 'Invalid regular expression' }
    )
    .transform((source) => new RegExp(source)),
]);

export const PromptInjectionConfigSchema = z.object({
  detectInjection: z.boolean().optional(),
  detectJailbreak: z.boolean().optional(),
  detectRoleplay: z.boolean().optional(),
  detectEncoding: z.boolean().optional(),
  detectContextManipulation: z.boolean().optional(),
  patterns: z.array(RegExpPatternSchema).optional(),
  classifier: InjectionClassifierSchema.optional(),
  llmModel: z.string().optional(),
  action: InjectionActionSchema.optional(),
  threshold: z.number().min(0).max(1).optional(),
  failMode: z.enum(['secure', 'open']).optional(),
  allowlist: z.array(z.string()).optional(),
});

export const PiiTypeSchema = z.enum([
  'email',
  'phone',
  'credit_card',
  'iban',
  'ssn',
  'ip_address',
  'api_key',
]);

export const PiiConfigSchema = z.object({
  mode: z.enum(['mask', 'redact', 'block']).optional(),
  detect: z.array(PiiTypeSchema).optional(),
  custom: z.array(z.object({ type: z.string().min(1), pattern: RegExpPatternSchema })).optional(),
});

export const SecurityConfigSchema = z.object({
  promptInjection: PromptInjectionConfigSchema.optional(),
  pii: PiiConfigSchema.optional(),
});

export const CompressionStrategySchema = z.enum([
  'truncate',
  'sliding-window',
  'summarize',
  'hybrid',
]);

export const ClearToolOutputsConfigSchema = z.object({
  trigger: z.number().int().nonnegative().optional(),
  keep: z.number().int().nonnegative().optional(),
  exclude: z.array(z.string()).optional(),
  clearInputs: z.boolean().optional(),
  clearAtLeast: z.number().int().nonnegative().optional(),
  cacheAware: z
    .union([z.boolean(), z.strictObject({ expectedTurns: z.number().int().positive() })])
    .optional(),
});

export const ContextManagerConfigSchema = z.object({
  enabled: z.boolean().optional(),
  strategy: CompressionStrategySchema.optional(),
  compressionThreshold: z.number().positive().optional(),
  outputReserve: z.number().positive().optional(),
  summaryModel: z.string().optional(),
  windowSize: z.number().positive().optional(),
  clearToolOutputs: z.union([z.boolean(), ClearToolOutputsConfigSchema]).optional(),
});

export const DeployTargetSchema = z.enum(['docker', 'fly']);
export const DeployServerSchema = z.enum(['express', 'fastify', 'hono', 'koa', 'tetsu', 'next']);
export const DeployKindSchema = z.enum(['server', 'worker']);
export const DeployVolumeSchema = z.object({
  path: z.string().min(1),
  name: z.string().optional(),
  size: z.number().int().positive().optional(),
});

export const DeployOllamaSchema = z.object({
  models: z
    .array(
      z.string().refine(isOllamaModelName, {
        message: 'Expected an Ollama model name, such as gemma4 or qwen3.5:9b',
      })
    )
    .optional(),
  gpu: z.boolean().optional(),
  image: z.string().min(1).optional(),
});

export const DeployConfigSchema = z.object({
  target: DeployTargetSchema.optional(),
  kind: DeployKindSchema.optional(),
  server: DeployServerSchema.optional(),
  port: z.number().int().min(1).max(65535).optional(),
  registry: z.string().optional(),
  image: z.string().optional(),
  app: z
    .string()
    .refine(isFlyAppName, {
      message:
        'Fly app names use lowercase letters, digits and dashes, start and end with a letter or digit, 63 characters at most',
    })
    .optional(),
  org: z
    .string()
    .refine(isFlyOrgSlug, {
      message: 'Fly organization slugs use lowercase letters, digits and dashes',
    })
    .optional(),
  region: z.string().optional(),
  instances: z.number().int().positive().optional(),
  services: z
    .object({
      redis: z.boolean().optional(),
      postgres: z.boolean().optional(),
      ollama: z.boolean().optional(),
    })
    .optional(),
  env: z.record(z.string(), z.string()).optional(),
  secrets: z.array(z.string()).optional(),
  health: z
    .object({
      path: z.string().optional(),
      interval: z.string().optional(),
      timeout: z.string().optional(),
    })
    .optional(),
  resources: z
    .object({
      memory: z.string().optional(),
      cpu: z.number().positive().optional(),
    })
    .optional(),
  volumes: z.array(DeployVolumeSchema).optional(),
  hostGateway: z.boolean().optional(),
  ollama: DeployOllamaSchema.optional(),
});

export const PromptsConfigSchema = z.object({
  autoDeployWinner: z.boolean().optional(),
});

/** How a run decides the tool calls no permission rule decides, see `PermissionMode` */
export const PermissionModeSchema = z.enum([
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypassPermissions',
  'dontAsk',
]);

/** The layers an "always allow" answer can save its rule to */
export const PermissionRememberLayerSchema = z.enum(['session', 'local', 'project', 'user']);

/** Where the permission settings files are read, see `PermissionSettingsOptions` */
export const PermissionSettingsOptionsSchema = z.object({
  root: z.string().optional(),
  userDirs: z.array(z.string()).optional(),
  managedDirs: z.array(z.string()).optional(),
  layers: z.array(z.enum(['managed', 'local', 'project', 'user'])).optional(),
  trusted: z.boolean().optional(),
});

/**
 * The classifier model of `auto` mode, see `PermissionClassifierModelConfig`. A classifier of your
 * own (a `classify` function) is given in code only
 */
export const PermissionClassifierModelSchema = z.object({
  model: z.string().min(1),
  instructions: z.string().optional(),
  timeout: z.number().positive().optional(),
  transcriptMessages: z.number().int().nonnegative().optional(),
});

/** Permission rules and modes of the runtime, see `PermissionsConfig` */
export const PermissionsConfigSchema = z.object({
  mode: PermissionModeSchema.optional(),
  allow: z.array(z.string()).optional(),
  ask: z.array(z.string()).optional(),
  deny: z.array(z.string()).optional(),
  settings: z.union([z.boolean(), PermissionSettingsOptionsSchema]).optional(),
  classifier: PermissionClassifierModelSchema.optional(),
  rememberIn: PermissionRememberLayerSchema.optional(),
  rememberLayers: z.array(PermissionRememberLayerSchema).optional(),
});

/** A limit of money, tokens or tool calls, see `BudgetLimits` */
export const BudgetLimitsSchema = z.object({
  maxCostUsd: z.number().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  maxToolCalls: z.number().int().positive().optional(),
});

/** Budgets of a session and of each agent in it, see `SessionBudgetConfig` */
export const SessionBudgetConfigSchema = z.object({
  session: BudgetLimitsSchema.optional(),
  agent: BudgetLimitsSchema.optional(),
  warnAt: z.number().min(0).max(1).optional(),
  allowRaise: z.boolean().optional(),
});

const HookCommonSchema = {
  if: z.string().optional(),
  timeout: z.number().positive().optional(),
  statusMessage: z.string().optional(),
  onFailure: z.enum(['continue', 'block']).optional(),
};

/** One hook handler of a settings file's `hooks`, see `HookHandlerConfig` */
export const HookHandlerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('command'),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    shell: z.enum(['bash', 'powershell']).optional(),
    async: z.boolean().optional(),
    ...HookCommonSchema,
  }),
  z.object({
    type: z.literal('http'),
    url: z.url(),
    headers: z.record(z.string(), z.string()).optional(),
    allowedEnvVars: z.array(z.string()).optional(),
    ...HookCommonSchema,
  }),
  z.object({
    type: z.literal('prompt'),
    prompt: z.string().min(1),
    model: z.string().optional(),
    continueOnBlock: z.boolean().optional(),
    ...HookCommonSchema,
  }),
  z.object({
    type: z.literal('mcp_tool'),
    server: z.string().min(1),
    tool: z.string().min(1),
    input: z.record(z.string(), z.unknown()).optional(),
    ...HookCommonSchema,
  }),
]);

/** The hooks by event, as a settings file writes them, see `HookSettings` */
export const HookSettingsSchema = z.partialRecord(
  z.enum([
    'SessionStart',
    'SessionEnd',
    'UserPromptSubmit',
    'PreToolUse',
    'PermissionRequest',
    'PostToolUse',
    'PostToolUseFailure',
    'PostToolBatch',
    'SubagentStart',
    'SubagentStop',
    'PreCompact',
    'PostCompact',
    'PreModelSwitch',
    'Stop',
    'Notification',
  ]),
  z.array(z.object({ matcher: z.string().optional(), hooks: z.array(HookHandlerSchema) }))
);

/**
 * The hooks of the runtime, see `HooksConfig`. The MCP caller and `onHookRun` are given in code
 * only
 */
export const HooksConfigSchema = z.object({
  hooks: HookSettingsSchema.optional(),
  settings: z
    .union([
      z.boolean(),
      PermissionSettingsOptionsSchema.extend({ trustedRoots: z.array(z.string()).optional() }),
    ])
    .optional(),
  promptModel: z.string().optional(),
  allowedHttpHookUrls: z.array(z.string()).optional(),
  httpHookAllowedEnvVars: z.array(z.string()).optional(),
  maxOutputBytes: z.number().int().positive().optional(),
  env: z.union([z.literal('inherit'), z.object({ allow: z.array(z.string()) })]).optional(),
});

/** Which project instruction files runs read, see `ProjectInstructionsOptions` */
export const ProjectInstructionsOptionsSchema = z.object({
  files: z.array(z.string().min(1)).optional(),
  rules: z.boolean().optional(),
  nested: z.boolean().optional(),
  maxImportDepth: z.number().int().nonnegative().optional(),
  allowImportsFrom: z.array(z.string()).optional(),
  maxChars: z.number().int().nonnegative().optional(),
});

/** Instructions the runtime adds to agents' prompts, see `InstructionsConfig` */
export const InstructionsConfigSchema = z.object({
  projectFiles: z.union([z.boolean(), ProjectInstructionsOptionsSchema]).optional(),
});

/** Where Markdown subagents and commands are read, see `DefinitionFileOptions` */
export const DefinitionFileOptionsSchema = z.object({
  root: z.string().optional(),
  userDirs: z.array(z.string()).optional(),
  managedDirs: z.array(z.string()).optional(),
  dirs: z.array(z.string()).optional(),
  trusted: z.boolean().optional(),
  trustedRoots: z.array(z.string()).optional(),
});

/** A subagent in code, as an entry of Claude Code's `--agents` JSON, see `SubagentDefinitionInput` */
export const SubagentDefinitionSchema = z.object({
  description: z.string().min(1),
  prompt: z.string().optional(),
  tools: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  model: z.string().optional(),
  permissionMode: PermissionModeSchema.optional(),
  maxTurns: z.number().int().positive().optional(),
  skills: z.array(z.string()).optional(),
  mcpServers: z
    .array(
      z.union([
        z.string(),
        z.object({ name: z.string(), config: z.record(z.string(), z.unknown()) }),
      ])
    )
    .optional(),
  hooks: HookSettingsSchema.optional(),
  memory: z.enum(['user', 'project', 'local']).optional(),
  background: z.boolean().optional(),
  isolation: z.literal('worktree').optional(),
  color: z.enum(['red', 'blue', 'green', 'yellow', 'purple', 'orange', 'pink', 'cyan']).optional(),
  effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
});

/**
 * The subagents of the runtime, see `SubagentsConfig`. The MCP connector, a message filter
 * function and the delegation callbacks are given in code only
 */
export const SubagentsConfigSchema = z.object({
  files: z.union([z.boolean(), DefinitionFileOptionsSchema]).optional(),
  agents: z.record(z.string(), SubagentDefinitionSchema).optional(),
  approvalMode: z.enum(['bubble', 'decline']).optional(),
  tools: z.enum(['agent', 'each', 'both']).optional(),
  maxDepth: z.number().int().nonnegative().optional(),
  maxBackground: z.number().int().positive().optional(),
  messages: z.enum(['none', 'conversation']).optional(),
});

/** A command in code, see `CommandDefinitionInput` */
export const CommandDefinitionSchema = z.object({
  template: z.string(),
  description: z.string().optional(),
  argumentHint: z.string().optional(),
  arguments: z.array(z.string()).optional(),
  allowedTools: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  model: z.string().optional(),
  effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
});

/** The commands of the runtime, see `CommandsConfig` */
export const CommandsConfigSchema = z.object({
  files: z.union([z.boolean(), DefinitionFileOptionsSchema]).optional(),
  commands: z.record(z.string(), z.union([z.string(), CommandDefinitionSchema])).optional(),
});

/**
 * Experimental. The plugins of the runtime, see `PluginsConfig`. Plugins in code, the MCP connector,
 * a secret store of your own and the callbacks are given in code only
 */
export const PluginsConfigSchema = z.object({
  dirs: z.array(z.string().min(1)).optional(),
  root: z.string().min(1).optional(),
  installed: z.union([z.boolean(), z.object({ root: z.string().min(1) })]).optional(),
  settings: z
    .union([
      z.boolean(),
      z.object({
        root: z.string().optional(),
        userDirs: z.array(z.string()).optional(),
        managedDirs: z.array(z.string()).optional(),
        layers: z.array(z.enum(['managed', 'user', 'project', 'local'])).optional(),
        trusted: z.boolean().optional(),
        trustedRoots: z.array(z.string()).optional(),
      }),
    ])
    .optional(),
  enabled: z.record(z.string(), z.boolean()).optional(),
  options: z
    .record(
      z.string(),
      z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
    )
    .optional(),
  permissions: z.object({ deny: z.array(z.string()).optional() }).optional(),
  isolation: z
    .object({
      activateTimeoutMs: z.number().int().positive().optional(),
      callTimeoutMs: z.number().int().positive().optional(),
      maxHeapMb: z.number().int().positive().optional(),
    })
    .optional(),
  watch: z
    .union([z.boolean(), z.object({ debounceMs: z.number().int().nonnegative().optional() })])
    .optional(),
});

/** What a run does when its thread has a run going on, see `CogitatorConfig.multitaskStrategy` */
export const MultitaskStrategySchema = z.enum(['enqueue', 'reject', 'interrupt', 'rollback']);

/**
 * Durable runs, see `CogitatorConfig.durable`. A file sets whether runs are durable, the lease and
 * the owner, a store of its own is given in code
 */
export const DurableRunsConfigSchema = z.union([
  z.boolean(),
  z.object({
    enabled: z.boolean().optional(),
    leaseMs: z.number().positive().optional(),
    owner: z.string().min(1).optional(),
    takeoverOnRestart: z.boolean().optional(),
    onStoreError: z.enum(['suspend', 'continue']).optional(),
    storeRetries: z.number().int().min(0).max(20).optional(),
  }),
]);

/** File checkpoints before every user message, see `CogitatorConfig.checkpoints` */
export const CheckpointsConfigSchema = z.union([
  z.boolean(),
  z.object({
    enabled: z.boolean().optional(),
    exclude: z.array(z.string().min(1)).optional(),
    maxFileBytes: z.number().int().positive().optional(),
    rewindFiles: z.boolean().optional(),
  }),
]);

/**
 * Experimental. The parts of `experimental_triggers` a config file can hold: routines (targets by
 * name, secrets as `{ env }` rather than text in the file), the poll interval and limits. Agents, workflows and stores come
 * from code
 */
export const TriggersConfigSchema = z.object({
  routines: z.array(RoutineSchema).optional(),
  pollInterval: z.number().int().positive().optional(),
  dedupTtlMs: z.number().int().positive().optional(),
  maxQueued: z.number().int().nonnegative().optional(),
  durable: z.boolean().optional(),
});

export const CogitatorConfigSchema = z.object({
  llm: LLMConfigSchema.optional(),
  multitaskStrategy: MultitaskStrategySchema.optional(),
  durable: DurableRunsConfigSchema.optional(),
  checkpoints: CheckpointsConfigSchema.optional(),
  prompts: PromptsConfigSchema.optional(),
  limits: LimitsConfigSchema.optional(),
  permissions: PermissionsConfigSchema.optional(),
  hooks: HooksConfigSchema.optional(),
  instructions: InstructionsConfigSchema.optional(),
  subagents: SubagentsConfigSchema.optional(),
  commands: CommandsConfigSchema.optional(),
  experimental_plugins: PluginsConfigSchema.optional(),
  experimental_triggers: TriggersConfigSchema.optional(),
  budget: SessionBudgetConfigSchema.optional(),
  memory: MemoryConfigSchema.optional(),
  sandbox: SandboxConfigSchema.optional(),
  reflection: ReflectionConfigSchema.optional(),
  guardrails: GuardrailConfigSchema.optional(),
  costRouting: CostRoutingConfigSchema.optional(),
  security: SecurityConfigSchema.optional(),
  context: ContextManagerConfigSchema.optional(),
  logging: LoggingConfigSchema.optional(),
  deploy: DeployConfigSchema.optional(),
});

export type CogitatorConfigInput = z.input<typeof CogitatorConfigSchema>;
export type CogitatorConfigOutput = z.output<typeof CogitatorConfigSchema>;
