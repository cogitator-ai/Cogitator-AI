import { z } from 'zod';

const McpServerSchema = z.object({
  command: z.string(),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()).optional(),
  /**
   * Whether the server's tools ask approval in chat before they run: `true` for every call,
   * `false` for none. Default: the tools the server marks destructive
   */
  requiresApproval: z.boolean().optional(),
});

const OwnerIdsSchema = z.array(z.string()).optional();

/** An email address, as `channels.email` takes them */
export const EMAIL_ADDRESS_PATTERN = /^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/;

/** An entry of `channels.email.allowFrom`: an address, a domain, `*.domain`, `@domain` or `*` */
export const EMAIL_ALLOW_FROM_PATTERN =
  /^(\*|(\*\.|@)?[^\s@*.]+(?:\.[^\s@*.]+)+|[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+)$/;

const EmailAddressSchema = z
  .string()
  .trim()
  .regex(EMAIL_ADDRESS_PATTERN, 'Not an email address')
  .transform((address) => address.toLowerCase());

const AssistantChannelsSchema = z.object({
  telegram: z.object({ ownerIds: OwnerIdsSchema }).optional(),
  discord: z.object({ ownerIds: OwnerIdsSchema }).optional(),
  slack: z.object({ ownerIds: OwnerIdsSchema }).optional(),
  whatsapp: z
    .object({
      ownerIds: OwnerIdsSchema,
      sessionPath: z.string().optional(),
    })
    .optional(),
  webchat: z
    .object({
      port: z.number().int().positive().default(8080),
      path: z.string().optional(),
    })
    .optional(),
  bluesky: z
    .object({
      ownerIds: OwnerIdsSchema,
      posts: z.boolean().optional(),
      directMessages: z.boolean().optional(),
      pollInterval: z.number().int().positive().optional(),
      tokenPath: z.string().optional(),
    })
    .optional(),
  threads: z
    .object({
      ownerIds: OwnerIdsSchema,
      webhook: z
        .object({
          port: z.number().int().positive(),
          path: z.string().optional(),
        })
        .optional(),
      pollInterval: z.number().int().positive().optional(),
      tokenPath: z.string().optional(),
    })
    .optional(),
  github: z
    .object({
      /**
       * GitHub user ids (numbers, as `https://api.github.com/users/<login>` shows them), written
       * as strings or numbers
       */
      ownerIds: z
        .array(z.union([z.string(), z.number().int().nonnegative().transform(String)]))
        .optional(),
      /** The server GitHub's webhook delivers to (default port 8787, path `/github/webhook`) */
      webhook: z
        .object({
          port: z.number().int().positive().default(8787),
          path: z
            .string()
            .regex(/^\//, 'The webhook path starts with /, such as /github/webhook')
            .optional(),
        })
        .default({ port: 8787 }),
      /** `mention` (default) answers only when `@login` is mentioned, `all` every new event */
      trigger: z.enum(['mention', 'all']).optional(),
      /** The repositories to answer in, `owner/repo` or `owner/*` (default every one) */
      repositories: z
        .array(z.string().regex(/^[^/\s]+\/([^/\s]+|\*)$/, 'A repository is owner/repo or owner/*'))
        .optional(),
      /** Whose events to answer by `author_association` (default OWNER, MEMBER, COLLABORATOR), or `any` */
      associations: z
        .union([
          z.array(
            z.enum([
              'OWNER',
              'MEMBER',
              'COLLABORATOR',
              'CONTRIBUTOR',
              'FIRST_TIME_CONTRIBUTOR',
              'FIRST_TIMER',
              'MANNEQUIN',
              'NONE',
            ])
          ),
          z.literal('any'),
        ])
        .optional(),
      /** Logins answered whatever their association */
      authors: z.array(z.string()).optional(),
      /** The bot's login, needed for a GitHub App installation token (`<app-slug>[bot]`) */
      login: z.string().optional(),
      allowBots: z.boolean().optional(),
      /** Stream answers into a comment it edits, at most every 3 seconds (default false) */
      stream: z.boolean().optional(),
    })
    .optional(),
  email: z
    .object({
      /**
       * Owner addresses, also answered whatever `allowFrom` says, but only when their sender
       * authentication passes (unless `senderAuth` is `off`), since a `From` can be forged
       */
      ownerIds: z.array(EmailAddressSchema).optional(),
      /** The bot's address (default `EMAIL_ADDRESS` from the env) */
      address: EmailAddressSchema.optional(),
      /** The display name of the mail it sends */
      name: z.string().optional(),
      /** Other addresses of the bot, never answered */
      aliases: z.array(EmailAddressSchema).optional(),
      /** Who it answers: addresses, domains, `*.domain` or `*` (default nobody but the owners) */
      allowFrom: z
        .array(
          z
            .string()
            .regex(
              EMAIL_ALLOW_FROM_PATTERN,
              'An allowFrom entry is an address, a domain, *.domain or *'
            )
        )
        .optional(),
      /** `when-reported` (default), `required` or `off`: how DKIM, SPF and DMARC results are used */
      senderAuth: z.enum(['required', 'when-reported', 'off']).optional(),
      /** The authserv-ids whose Authentication-Results count (default the topmost header) */
      trustedAuthservIds: z.array(z.string()).optional(),
      /** The subject of mail that starts a conversation */
      subject: z.string().optional(),
      /** Read mail over IMAP, host, port, user and password may also come from EMAIL_IMAP_* */
      imap: z
        .object({
          host: z.string().optional(),
          port: z.number().int().positive().optional(),
          secure: z.boolean().optional(),
          mailbox: z.string().optional(),
          pollInterval: z.number().int().positive().optional(),
          lookbackDays: z.number().positive().optional(),
        })
        .optional(),
      /** Send over SMTP, host, port, user and password may also come from EMAIL_SMTP_* */
      smtp: z
        .object({
          host: z.string().optional(),
          port: z.number().int().positive().optional(),
          secure: z.boolean().optional(),
        })
        .optional(),
      /** Take mail from a provider's inbound webhook, on its own server (default port 8788) */
      webhook: z
        .object({
          provider: z.enum(['mailgun', 'postmark', 'sendgrid']),
          port: z.number().int().positive().default(8788),
          path: z
            .string()
            .regex(/^\//, 'The webhook path starts with /, such as /email/webhook')
            .optional(),
        })
        .optional(),
    })
    .optional(),
  teams: z
    .object({
      /** Owner ids: Entra object ids (`aadObjectId`) of the users given owner rights */
      ownerIds: OwnerIdsSchema,
      /** `SingleTenant` (default) or `MultiTenant` (legacy bots), a managed identity needs code */
      appType: z.enum(['SingleTenant', 'MultiTenant', 'UserAssignedMSI']).optional(),
      /** The tenant of the app registration (default `TEAMS_TENANT_ID` from the env) */
      tenantId: z.string().trim().min(1).optional(),
      /** The tenants whose users it answers, or `*` (default the bot's own tenant) */
      tenants: z.union([z.array(z.string().trim().min(1)).min(1), z.literal('*')]).optional(),
      /** Answer only these users, by Entra object id or Teams user id */
      users: z.array(z.string().trim().min(1)).optional(),
      /** `mention` (default) answers @mentions in group chats and channels, `all` every message */
      trigger: z.enum(['mention', 'all']).optional(),
      /** The hosts a service URL may have, such as smba.trafficmanager.net */
      serviceUrlHosts: z.array(z.string().trim().min(1)).optional(),
      /** The messaging endpoint the bot serves (default port 3978, path `/api/messages`) */
      webhook: z
        .object({
          port: z.number().int().positive().default(3978),
          path: z
            .string()
            .regex(/^\//, 'The webhook path starts with /, such as /api/messages')
            .optional(),
        })
        .default({ port: 3978 }),
    })
    .refine((teams) => teams.appType !== 'MultiTenant' || teams.tenants !== undefined, {
      message: 'A MultiTenant bot needs tenants: the tenants it answers, or *',
      path: ['tenants'],
    })
    .refine((teams) => teams.appType !== 'UserAssignedMSI', {
      message: 'A UserAssignedMSI bot needs a tokenProvider: create it with teamsChannel() in code',
      path: ['appType'],
    })
    .optional(),
});

const ApprovalsSchema = z
  .object({
    approveWords: z.array(z.string()).optional(),
    denyWords: z.array(z.string()).optional(),
    notAllowedMessage: z.string().optional(),
  })
  .optional();

const AssistantCapabilitiesSchema = z.object({
  webSearch: z.boolean().optional(),
  fileSystem: z.object({ paths: z.array(z.string()) }).optional(),
  github: z.boolean().optional(),
  deviceTools: z.boolean().optional(),
  browser: z
    .union([
      z.boolean(),
      z.object({
        headless: z.boolean().default(true),
        stealth: z.boolean().default(false),
        uploadDirs: z.array(z.string().min(1)).optional(),
      }),
    ])
    .optional(),
  scheduler: z.boolean().optional(),
  rag: z.object({ paths: z.array(z.string()) }).optional(),
  selfConfig: z.boolean().optional(),
  selfTools: z
    .union([
      z.boolean(),
      z.object({
        path: z.string().optional(),
      }),
    ])
    .optional(),
});

const AssistantMemorySchema = z.object({
  adapter: z.enum(['sqlite', 'postgres']).default('sqlite'),
  path: z.string().optional(),
  connectionString: z.string().optional(),
  autoExtract: z.boolean().default(true),
  knowledgeGraph: z.boolean().default(true),
  /** `threshold` counts messages: the thread is compacted once it holds that many */
  compaction: z.object({ threshold: z.number() }).optional(),
});

/** How the gateway names and orders conversation threads */
const AssistantSessionSchema = z.object({
  /** `sequential` (default) answers a thread's messages one at a time, `parallel` all at once */
  queueMode: z
    .enum(['parallel', 'sequential', 'collect', 'enqueue', 'reject', 'interrupt', 'rollback'])
    .optional(),
  /**
   * `conversation` (default): a thread per user per chat, topic or post thread. `legacy`: a thread
   * per user per channel, as before, to keep the threads stored by earlier versions
   */
  threadKey: z.enum(['conversation', 'legacy']).optional(),
});

const CommandAccessSchema = z
  .object({
    authorized: z.array(z.string()).optional(),
    publicCommands: z.array(z.string()).optional(),
  })
  .optional();

const SecuritySchema = z
  .object({
    dmPolicy: z.enum(['open', 'allowlist', 'pairing', 'disabled']).default('open'),
    allowlist: z.array(z.string()).optional(),
    groupPolicy: z.enum(['open', 'allowlist', 'disabled']).default('open'),
    groupAllowlist: z.array(z.string()).optional(),
    storePath: z.string().optional(),
    commandAccess: CommandAccessSchema,
  })
  .optional();

export const AssistantConfigSchema = z.object({
  name: z.string(),
  personality: z.string(),
  llm: z.object({
    provider: z.enum(['google', 'openai', 'anthropic', 'ollama']),
    model: z.string(),
  }),
  channels: AssistantChannelsSchema.optional().default({}),
  capabilities: AssistantCapabilitiesSchema.optional().default({}),
  mcpServers: z.record(z.string(), McpServerSchema).optional(),
  memory: AssistantMemorySchema.optional().default({
    adapter: 'sqlite',
    autoExtract: true,
    knowledgeGraph: true,
  }),
  security: SecuritySchema,
  approvals: ApprovalsSchema,
  session: AssistantSessionSchema.optional(),
  stream: z
    .object({
      flushInterval: z.number().default(600),
      minChunkSize: z.number().default(30),
    })
    .optional(),
  rateLimit: z
    .object({
      maxPerMinute: z.number().default(30),
    })
    .optional(),
});

export type AssistantConfigInput = z.input<typeof AssistantConfigSchema>;
export type AssistantConfigOutput = z.output<typeof AssistantConfigSchema>;
