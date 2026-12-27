/**
 * LLM Backend types
 */

import type { Message, ToolCall } from './message';
import type { ToolSchema } from './tool';

/** The backend a model string runs on, and the model name that backend expects. */
export interface ModelRoute {
  backend: LLMBackend;
  model: string;
}

export type LLMProvider =
  | 'ollama'
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'azure'
  | 'bedrock'
  | 'vllm'
  | 'mistral'
  | 'groq'
  | 'together'
  | 'deepseek'
  | 'openrouter';

/**
 * The provider name a backend reports: a built-in {@link LLMProvider}, or the
 * name of a backend of your own (`llm.backends`) or of a registered plugin.
 */
export type LLMBackendProvider = LLMProvider | (string & {});

export interface LLMConfig {
  provider: LLMProvider;
  model: string;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stopSequences?: string[];
}

export type LLMResponseFormat =
  | { type: 'text' }
  | { type: 'json_object' }
  | { type: 'json_schema'; jsonSchema: JsonSchemaFormat };

export interface JsonSchemaFormat {
  name: string;
  description?: string;
  schema: Record<string, unknown>;
  strict?: boolean;
}

export type ToolChoice =
  'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };

/**
 * How hard a reasoning model thinks, from `none` (no thinking where the model
 * allows turning it off, otherwise its lowest level) to `max`. Each backend
 * maps it to its provider: Anthropic `output_config.effort` with adaptive
 * thinking (or a thinking budget on older Claude models), OpenAI
 * `reasoning.effort`, Gemini `thinkingConfig`, Ollama `think`.
 */
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ReasoningConfig {
  effort?: ReasoningEffort;
  /**
   * Thinking token budget, for providers that take one: Gemini 2.5
   * `thinkingBudget` and Claude models before 4.6. Ignored elsewhere.
   */
  budgetTokens?: number;
  /**
   * Return a readable summary of the reasoning: `ChatResponse.reasoning`, and
   * `delta.reasoning` while streaming. Providers never return the raw chain
   * of thought; without it most return nothing.
   */
  summary?: boolean;
}

/**
 * Provider prompt caching. Anthropic caches the stable prefix of a request
 * (tools, system prompt, history) only when asked, so the backend marks it;
 * OpenAI and Gemini cache on their own and report the hits. GPT-6.2 and later
 * also get a mark at the end of the agent's instructions.
 */
export interface PromptCacheConfig {
  /** How long Anthropic keeps a cached prefix (default `5m`) */
  ttl?: '5m' | '1h';
  /**
   * Whether a request also marks the end of its conversation, so the next turn reads everything
   * before it from the cache. By default it does when another turn is likely: the request offers
   * tools (a tool loop may follow) or continues earlier turns. A single turn with unique input
   * would only pay the cache write premium on it. The system prompt is marked either way.
   */
  conversation?: boolean;
}

/**
 * How long a model answer may take in exchange for a lower price: OpenAI aims to answer within 2
 * hours at 30% less, within 8 hours at 40% less. A target, not a guarantee
 */
export type CompletionWindow = '2h' | '8h';

/** A request that waits for its answer in the provider's queue, see `RunOptions.completionWindow` */
export interface QueuedCompletion {
  window: CompletionWindow;
  /** Names related requests, such as the steps of one run: later ones get a better place in the queue */
  continuationId?: string;
  /**
   * Has the provider keep the answer for its usual retention time, so another process can still
   * fetch it. Without it the answer is gone minutes after it is ready
   */
  store?: boolean;
  /** An answer ordered before, by the process that ran this before: it is waited for, not ordered again */
  responseId?: string;
  /** The provider took the request. The backend waits for this before it waits for the answer */
  onQueued?: (responseId: string) => void | Promise<void>;
  /** Whether an abort leaves the answer in the queue, for another process to fetch. By default it is cancelled */
  keepOnAbort?: () => boolean;
  /**
   * Aborts once nobody will ask for the answer again, such as after another model answered: one
   * still in the queue is cancelled then. A failed call alone does not cancel it, for a retry
   */
  abandoned?: AbortSignal;
}

export interface ChatRequest {
  model: string;
  messages: Message[];
  tools?: ToolSchema[];
  toolChoice?: ToolChoice;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stop?: string[];
  stream?: boolean;
  responseFormat?: LLMResponseFormat;
  reasoning?: ReasoningConfig;
  /** Prompt caching; `false` turns it off where the provider allows */
  cache?: PromptCacheConfig | false;
  /**
   * The start of the system prompt that stays the same from run to run: the agent's
   * instructions, before the run context and anything else a run adds. With `cache`, backends
   * that mark their cache put a breakpoint at its end, so runs with different input share it.
   */
  cachePrefix?: string;
  /** Waits for a cheaper answer in the provider's queue, for backends that say they can */
  queued?: QueuedCompletion;
  /** Abort signal for cancelling the provider request. */
  signal?: AbortSignal;
}

/**
 * Why a model turn ended, the same for every provider:
 * - `stop`: the model finished its answer
 * - `tool_calls`: the model asked for the calls in `toolCalls`, all of them complete
 * - `length`: the output hit the token limit, so the answer is cut off; a turn cut inside a tool
 *   call carries no tool calls, since they may be incomplete
 * - `content_filter`: the provider's safety system withheld or cut the answer
 * - `refusal`: the model declined to answer; `content` holds its explanation when it gave one
 * - `error`: the provider ended the turn abnormally, e.g. with malformed output
 *
 * Only `tool_calls` runs tools. Backends report the provider's own reason and the runtime settles
 * the turn with `normalizeTurn` from `@cogitator-ai/core`, so a turn with complete tool calls is a
 * tool turn even when the provider reported `stop` for it.
 */
export type FinishReason =
  'stop' | 'tool_calls' | 'length' | 'content_filter' | 'refusal' | 'error';

export interface ChatResponse {
  id: string;
  content: string;
  toolCalls?: ToolCall[];
  finishReason: FinishReason;
  /**
   * The provider's own explanation of how the turn ended, when it gives one, such as Gemini's
   * `finishMessage` for a malformed function call. A run that ends in an `error` turn reports it
   */
  finishMessage?: string;
  usage: ChatUsage;
  /** Readable summary of the model's reasoning, when the provider returned one */
  reasoning?: string;
}

export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Input tokens served from the provider prompt cache; already counted in `inputTokens`. */
  cachedInputTokens?: number;
  /** Input tokens written to the provider prompt cache; already counted in `inputTokens`. */
  cacheWriteTokens?: number;
  /**
   * The part of `cacheWriteTokens` written with the 1-hour TTL, which Anthropic bills at twice
   * the input price instead of the 5-minute write price.
   */
  cacheWrite1hTokens?: number;
  /** Hidden reasoning tokens; already counted in `outputTokens`. */
  reasoningTokens?: number;
  /**
   * What the provider charged for this call in USD, when it reports it (OpenRouter does). The
   * runtime prefers it over prices from the model registry.
   */
  cost?: number;
  /** The share the provider takes off the model's price for this call, such as `0.3` for 30% */
  discount?: number;
}

/** A piece of a tool call the model is writing, see `ChatStreamChunk.delta.toolInput` */
export type ToolInputStreamPart =
  | { type: 'start'; toolCallId: string; toolName: string }
  | { type: 'delta'; toolCallId: string; delta: string }
  | { type: 'end'; toolCallId: string };

export interface ChatStreamChunk {
  id: string;
  delta: {
    content?: string;
    /** Piece of the reasoning summary */
    reasoning?: string;
    toolCalls?: Partial<ToolCall>[];
    /**
     * Tool calls as the model writes them, before they are complete: a `start` once the call's
     * id and name are known, then `delta`s of its JSON arguments, and an `end` once the model
     * finished writing the call, when the provider says so. The complete call still comes in
     * `toolCalls`. Backends that get whole calls only leave it out, the runtime then reports each
     * call in one piece when it arrives
     */
    toolInput?: ToolInputStreamPart[];
  };
  /** Set on the chunk that ends the turn */
  finishReason?: FinishReason;
  /** The provider's explanation of how the turn ended, see `ChatResponse.finishMessage` */
  finishMessage?: string;
  /** Usage data, typically included only in the final chunk */
  usage?: ChatUsage;
}

export interface LLMBackend {
  readonly provider: LLMBackendProvider;
  chat(request: ChatRequest): Promise<ChatResponse>;
  chatStream(request: ChatRequest): AsyncGenerator<ChatStreamChunk>;
  complete?(request: Omit<ChatRequest, 'model'> & { model?: string }): Promise<ChatResponse>;
  /** Whether the backend can wait for an answer in the provider's queue (`ChatRequest.queued`) */
  readonly supportsCompletionWindow?: boolean;
}

/**
 * How the runtime retries LLM calls that fail with a retryable error: rate
 * limits, 5xx, timeouts and dropped connections. A stream is retried only
 * until its first chunk arrives.
 */
export interface LLMRetryConfig {
  /** Attempts after the first one (default 2) */
  maxRetries?: number;
  /** Delay before the first retry when the provider names none, doubled on each retry (default 1000 ms) */
  baseDelay?: number;
  /** Cap for that backoff (default 30000 ms) */
  maxDelay?: number;
  /** Longest `Retry-After` worth waiting for; a longer one fails the call at once (default 60000 ms) */
  maxRetryAfter?: number;
  /**
   * Longest wait for one call, in ms: a call with no answer by then is aborted and retried like a
   * dropped connection, as `LLM_TIMEOUT`. A stream gets this long for each chunk. Off by default,
   * so a call waits for as long as the provider's SDK does.
   */
  requestTimeout?: number;
  /** Called before each retry */
  onRetry?: (event: LLMRetryEvent) => void;
}

export interface LLMRetryEvent {
  provider: string;
  model: string;
  /** The retry about to start, from 1 */
  attempt: number;
  /** Milliseconds until it starts */
  delay: number;
  error: Error;
}

/**
 * The price of a model in USD per million tokens, for `llm.pricing`. Cache prices default to
 * the input price.
 */
export interface ModelPriceConfig {
  input: number;
  output: number;
  /** Input served from the provider's prompt cache */
  inputCached?: number;
  /** Input written to the prompt cache, with the default 5-minute TTL */
  inputCacheWrite?: number;
  /** Input written to the prompt cache with the 1-hour TTL */
  inputCacheWrite1h?: number;
}

/**
 * Type-safe provider configuration interfaces
 */

export interface OllamaProviderConfig {
  baseUrl: string;
  apiKey?: string;
  /** Headers sent with every chat request, for a gateway that needs its own (auth, routing, tracing). */
  headers?: Record<string, string>;
}

export interface OpenAIProviderConfig {
  apiKey: string;
  baseUrl?: string;
  /**
   * Wire API used for the official OpenAI provider. Defaults to `'responses'` for api.openai.com
   * and to `'chat-completions'` when `baseUrl` points at another OpenAI-compatible server.
   */
  api?: OpenAIWireApi;
  /**
   * What the server at `baseUrl` understands, by name or field by field: see
   * {@link OpenAICompatibleProfile}. Defaults to `'openai'` for api.openai.com and `'generic'`
   * for any other server.
   */
  profile?: OpenAICompatibleServer | OpenAICompatibleProfile;
  /** Headers sent with every request, for a gateway that needs its own (auth, routing, tracing). */
  headers?: Record<string, string>;
}

export type OpenAIWireApi = 'responses' | 'chat-completions';

/**
 * OpenAI-compatible servers with a known profile. `generic` is any other server: it gets
 * `max_tokens`, `stream_options` and `reasoning_effort` as they are.
 */
export type OpenAICompatibleServer =
  | 'openai'
  | 'generic'
  | 'vllm'
  | 'ollama'
  | 'lmstudio'
  | 'llamacpp'
  | 'groq'
  | 'together'
  | 'deepseek'
  | 'mistral'
  | 'openrouter';

/**
 * The Chat Completions request fields an OpenAI-compatible server understands, so a request
 * carries only what it takes: some servers reject fields they do not know (Mistral answers 422).
 * Each field left out keeps the value of the server's preset.
 */
export interface OpenAICompatibleProfile {
  /** Starts from this preset (default: the provider's own) */
  server?: OpenAICompatibleServer;
  /** The field the output token limit goes in */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  /** Whether streams ask for usage with `stream_options: { include_usage: true }` */
  streamUsage?: boolean;
  /**
   * Whether `reasoning.effort` is sent as `reasoning_effort`: `true` as it is, `false` never, or
   * the values the server takes, an effort it does not take sent as the nearest one it does.
   */
  reasoningEffort?: boolean | readonly ReasoningEffort[];
  /**
   * Whether the reasoning a model wrote before its tool calls goes back with them as
   * `reasoning_content`, as DeepSeek requires of a conversation with tools
   */
  replayReasoning?: boolean;
}

export interface AnthropicProviderConfig {
  apiKey: string;
  /** The API base (default `https://api.anthropic.com`): a proxy or gateway in front of Anthropic. */
  baseUrl?: string;
  /** Headers sent with every request, for a gateway that needs its own (auth, routing, tracing). */
  headers?: Record<string, string>;
}

export interface GoogleProviderConfig {
  apiKey: string;
  /**
   * The Gemini API base with its version (default `https://generativelanguage.googleapis.com/v1beta`):
   * a proxy or gateway in front of the Gemini API.
   */
  baseUrl?: string;
  /** Headers sent with every request, for a gateway that needs its own (auth, routing, tracing). */
  headers?: Record<string, string>;
}

export interface AzureProviderConfig {
  endpoint: string;
  apiKey: string;
  /** Defaults to `2025-04-01-preview`, the first version that serves GPT-5 and o-series models */
  apiVersion?: string;
  deployment?: string;
  /**
   * The model the deployments serve, e.g. `gpt-6.2-sol`, when their names do not say. Reasoning models
   * (o-series, GPT-5 and later) get no sampling parameters and `max_completion_tokens`.
   */
  model?: string;
}

/**
 * Bedrock settings. Leave the credentials unset to let the AWS SDK resolve them
 * (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`,
 * `AWS_PROFILE`, SSO, instance roles). Static credentials apply only when both
 * `accessKeyId` and `secretAccessKey` are set.
 */
export interface BedrockProviderConfig {
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** Session token of temporary credentials (STS, SSO, CI roles), sent with the static keys */
  sessionToken?: string;
  /** Named profile from the shared AWS config files, used when no static keys are set */
  profile?: string;
  /** The Bedrock Runtime endpoint, such as a VPC endpoint or a proxy (default: the region's) */
  endpoint?: string;
}

export interface VLLMProviderConfig {
  baseUrl: string;
  /** What the server understands, see {@link OpenAICompatibleProfile} (default `'vllm'`) */
  profile?: OpenAICompatibleServer | OpenAICompatibleProfile;
  /** Headers sent with every request */
  headers?: Record<string, string>;
}

export interface MistralProviderConfig {
  apiKey: string;
}

export interface GroqProviderConfig {
  apiKey: string;
}

export interface TogetherProviderConfig {
  apiKey: string;
}

export interface DeepSeekProviderConfig {
  apiKey: string;
}

/** OpenRouter: chat models of every provider, and decision models through `cog.decide()`. */
export interface OpenRouterProviderConfig {
  apiKey: string;
  /** The API base (default `https://openrouter.ai/api/v1`). */
  baseUrl?: string;
  /** Headers sent with every request, such as OpenRouter's `HTTP-Referer` and `X-Title` app attribution */
  headers?: Record<string, string>;
}

/**
 * Map of provider names to their config types
 */
export interface ProviderConfigMap {
  ollama: OllamaProviderConfig;
  openai: OpenAIProviderConfig;
  anthropic: AnthropicProviderConfig;
  google: GoogleProviderConfig;
  azure: AzureProviderConfig;
  bedrock: BedrockProviderConfig;
  vllm: VLLMProviderConfig;
  mistral: MistralProviderConfig;
  groq: GroqProviderConfig;
  together: TogetherProviderConfig;
  deepseek: DeepSeekProviderConfig;
  openrouter: OpenRouterProviderConfig;
}

/**
 * All provider configs as a partial record
 */
export type LLMProvidersConfig = {
  [K in LLMProvider]?: ProviderConfigMap[K];
};

/**
 * Discriminated union for type-safe backend initialization
 */
export type LLMBackendConfig =
  | { provider: 'ollama'; config: OllamaProviderConfig }
  | { provider: 'openai'; config: OpenAIProviderConfig }
  | { provider: 'anthropic'; config: AnthropicProviderConfig }
  | { provider: 'google'; config: GoogleProviderConfig }
  | { provider: 'azure'; config: AzureProviderConfig }
  | { provider: 'bedrock'; config: BedrockProviderConfig }
  | { provider: 'vllm'; config: VLLMProviderConfig }
  | { provider: 'mistral'; config: MistralProviderConfig }
  | { provider: 'groq'; config: GroqProviderConfig }
  | { provider: 'together'; config: TogetherProviderConfig }
  | { provider: 'deepseek'; config: DeepSeekProviderConfig };
