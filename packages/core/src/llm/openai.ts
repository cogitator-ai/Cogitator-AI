import OpenAI from 'openai';
import type { Response, ResponseStreamEvent } from 'openai/resources/responses/responses';
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  LLMBackendProvider,
  OpenAICompatibleProfile,
  OpenAICompatibleServer,
  OpenAIWireApi,
  QueuedCompletion,
} from '@cogitator-ai/types';
import { ErrorCode } from '@cogitator-ai/types';
import {
  OpenAICompatibleBackend,
  cacheBreakpoints,
  type PromptCacheParams,
} from './openai-compatible-base';
import {
  promptCacheMarks,
  splitSystemPrompt,
  type CacheControl,
  type PromptCacheMarks,
} from './prompt-cache';
import { abortReason, LLMError, type LLMErrorContext } from './errors';
import {
  OPENAI_COMPATIBLE_PROFILES,
  resolveOpenAICompatibleProfile,
  type ResolvedOpenAICompatibleProfile,
} from './openai-profiles';
import { OpenAIResponseQueue, windowDiscount } from './openai-queue';
import {
  DEFAULT_OPENAI_MODEL,
  buildResponsesParams,
  isOpenAIReasoningModel,
  parseResponsesResponse,
  readResponsesStream,
} from './openai-responses';

interface OpenAIConfig {
  apiKey: string;
  baseUrl?: string;
  /** Name the backend reports (errors, traces); a built-in provider or your own, e.g. `openrouter`. */
  provider?: LLMBackendProvider;
  /**
   * Wire API to use. Defaults to the Responses API for the official OpenAI endpoint and to
   * Chat Completions for every other OpenAI-compatible server.
   */
  api?: OpenAIWireApi;
  /**
   * What the server understands, by name or field by field. Defaults to the provider's preset
   * (`openai` for api.openai.com, `mistral`, `groq`, ... for those providers), and to `generic`
   * for any other server.
   */
  profile?: OpenAICompatibleServer | OpenAICompatibleProfile;
  /** Headers sent with every request. */
  headers?: Record<string, string>;
  /** Retries the provider's SDK makes on its own; leave unset for the SDK default. The runtime passes 0 and retries itself. */
  maxRetries?: number;
}

const OFFICIAL_OPENAI_HOST = 'api.openai.com';
const OPENROUTER_HOST = 'openrouter.ai';

function hostOf(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return undefined;
  }
}

function isOfficialEndpoint(baseUrl: string | undefined): boolean {
  return !baseUrl || hostOf(baseUrl) === OFFICIAL_OPENAI_HOST;
}

/** The preset of a provider that has one, `generic` for any other OpenAI-compatible server. */
function defaultServer(provider: LLMBackendProvider): OpenAICompatibleServer {
  return provider !== 'openai' && provider in OPENAI_COMPATIBLE_PROFILES
    ? (provider as OpenAICompatibleServer)
    : 'generic';
}

/** A system text part carrying a cache breakpoint, as OpenRouter takes it for Claude. */
type CacheMarkedTextPart = OpenAI.Chat.ChatCompletionContentPartText & {
  cache_control?: CacheControl;
};

/** Claude as OpenRouter names it: `anthropic/claude-...`. */
function isClaudeModel(model: string): boolean {
  return /^anthropic\//i.test(model);
}

export class OpenAIBackend extends OpenAICompatibleBackend {
  readonly provider: LLMBackendProvider;
  readonly api: OpenAIWireApi;
  protected client: OpenAI;
  protected override readonly profile: ResolvedOpenAICompatibleProfile;
  private readonly official: boolean;
  private readonly openRouter: boolean;
  private readonly queue = new OpenAIResponseQueue(() => this.client.responses);

  constructor(config: OpenAIConfig) {
    super();
    this.provider = config.provider ?? 'openai';
    this.official = this.provider === 'openai' && isOfficialEndpoint(config.baseUrl);
    this.openRouter = this.provider === 'openrouter' || hostOf(config.baseUrl) === OPENROUTER_HOST;
    this.profile = resolveOpenAICompatibleProfile(
      this.official ? 'openai' : defaultServer(this.provider),
      config.profile
    );
    this.api = config.api ?? (this.official ? 'responses' : 'chat-completions');
    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      maxRetries: config.maxRetries,
      ...(config.headers && { defaultHeaders: config.headers }),
    });
  }

  /** Only OpenAI has completion windows, and only on its Responses API */
  get supportsCompletionWindow(): boolean {
    return this.provider === 'openai' && this.api === 'responses';
  }

  protected override supportsResponseFormatWithTools(): boolean {
    return this.official;
  }

  /** OpenAI itself, or a proxy in front of it, serves OpenAI's reasoning models under their names. */
  protected override isReasoningModel(model: string): boolean {
    return this.provider === 'openai' && isOpenAIReasoningModel(model);
  }

  /**
   * Claude through OpenRouter caches only a prompt marked for it, the way Anthropic's own API
   * takes the marks, so a long system prompt is billed in full on every call without them.
   * Other models there, like OpenAI's, cache on their own. Only OpenRouter gets the marks: other
   * OpenAI-compatible servers may reject fields they do not know.
   */
  private claudeCacheMarks(request: ChatRequest, model: string): PromptCacheMarks | undefined {
    return this.openRouter && isClaudeModel(model) ? promptCacheMarks(request) : undefined;
  }

  /** The end of the conversation, as Anthropic's top-level `cache_control` marks it. */
  protected override promptCacheParams(request: ChatRequest, model: string): PromptCacheParams {
    const marks = this.claudeCacheMarks(request, model);
    return marks?.conversation ? { cache_control: marks.control } : {};
  }

  /**
   * The end of the stable system prompt: the system message becomes text blocks, the agent's
   * instructions marked and what the run added after them left unmarked, so runs with different
   * input read the instructions from the cache.
   */
  protected override markPromptCache(
    messages: OpenAI.Chat.ChatCompletionMessageParam[],
    request: ChatRequest,
    model: string
  ): OpenAI.Chat.ChatCompletionMessageParam[] {
    const marks = this.claudeCacheMarks(request, model);
    if (!marks) return messages;
    const index = messages.findIndex((message) => message.role === 'system');
    const system = messages[index];
    const split =
      marks.systemPrefix && system?.role === 'system' && typeof system.content === 'string'
        ? splitSystemPrompt(system.content, marks.systemPrefix)
        : undefined;
    return messages.map((message, i) => {
      if (i === index && split) {
        const content: CacheMarkedTextPart[] = [
          { type: 'text', text: split.stable, cache_control: marks.control },
          ...(split.rest.trim() ? [{ type: 'text' as const, text: split.rest }] : []),
        ];
        return { role: 'system', content };
      }
      return cacheBreakpoints.has(message) ? withCacheEnd(message, marks.control) : message;
    });
  }

  protected override resolveModel(request: ChatRequest): string {
    if (request.model) return request.model;
    return this.provider === 'openai' ? DEFAULT_OPENAI_MODEL : request.model;
  }

  override async chat(request: ChatRequest): Promise<ChatResponse> {
    if (request.queued) return this.queuedChat(request, request.queued);
    if (!this.usesResponses(request)) {
      return super.chat(request);
    }

    const model = this.resolveModel(request);
    const ctx = this.errorContext(model);
    const params = {
      ...buildResponsesParams(request, model, this.profile),
      stream: false as const,
    };

    let response: Response;
    try {
      response = request.signal
        ? await this.client.responses.create(params, { signal: request.signal })
        : await this.client.responses.create(params);
    } catch (e) {
      throw abortReason(request.signal) ?? this.wrapAPIError(e, ctx);
    }
    return parseResponsesResponse(response, ctx);
  }

  /** The answer to a request that waits in a completion window */
  private async queuedChat(request: ChatRequest, queued: QueuedCompletion): Promise<ChatResponse> {
    const model = this.resolveModel(request);
    const ctx = this.errorContext(model);
    if (!this.supportsCompletionWindow || !this.usesResponses(request)) {
      throw new LLMError(
        `A completion window needs OpenAI's Responses API${request.stop?.length ? ', which takes no stop sequences' : ''}`,
        ErrorCode.CONFIGURATION_ERROR,
        ctx
      );
    }
    const response = await this.queue.answer({
      params: buildResponsesParams(request, model, this.profile),
      queued,
      signal: request.signal,
      ctx,
      wrap: (error) => this.wrapAPIError(error, ctx),
    });
    const answer = parseResponsesResponse(response, ctx);
    const discount = windowDiscount(response, queued.window);
    return discount === undefined ? answer : { ...answer, usage: { ...answer.usage, discount } };
  }

  /** A request in a completion window is not streamed: its whole answer comes as one chunk */
  override async *chatStream(request: ChatRequest): AsyncGenerator<ChatStreamChunk> {
    if (request.queued) {
      const answer = await this.queuedChat(request, request.queued);
      yield {
        id: answer.id,
        delta: {
          ...(answer.reasoning && { reasoning: answer.reasoning }),
          ...(answer.content && { content: answer.content }),
          ...(answer.toolCalls && { toolCalls: answer.toolCalls }),
        },
        finishReason: answer.finishReason,
        usage: answer.usage,
      };
      return;
    }
    if (!this.usesResponses(request)) {
      yield* super.chatStream(request);
      return;
    }

    const model = this.resolveModel(request);
    const ctx = this.errorContext(model);
    const params = { ...buildResponsesParams(request, model, this.profile), stream: true as const };

    let stream: AsyncIterable<ResponseStreamEvent>;
    try {
      stream = request.signal
        ? await this.client.responses.create(params, { signal: request.signal })
        : await this.client.responses.create(params);
    } catch (e) {
      throw abortReason(request.signal) ?? this.wrapAPIError(e, ctx);
    }

    yield* this.guardStream(readResponsesStream(stream, ctx), request.signal, (error) =>
      this.wrapAPIError(error, ctx)
    );
  }

  /**
   * The Responses API has no stop-sequence parameter, so requests that need one keep using
   * Chat Completions, exactly as before the migration.
   */
  private usesResponses(request: ChatRequest): boolean {
    return this.api === 'responses' && !request.stop?.length;
  }

  private errorContext(model: string): LLMErrorContext {
    return { provider: this.provider, model, endpoint: this.client.baseURL };
  }
}

/**
 * `message` with its last text marked as a cache breakpoint, as OpenRouter takes it for Claude.
 * A message with no text to carry the mark, such as an assistant turn of tool calls alone, stays
 * as it is.
 */
function withCacheEnd(
  message: OpenAI.Chat.ChatCompletionMessageParam,
  control: CacheControl
): OpenAI.Chat.ChatCompletionMessageParam {
  const content = message.content;
  if (typeof content === 'string') {
    if (!content) return message;
    const marked: CacheMarkedTextPart[] = [{ type: 'text', text: content, cache_control: control }];
    return { ...message, content: marked } as OpenAI.Chat.ChatCompletionMessageParam;
  }
  if (!Array.isArray(content)) return message;
  const last = content.at(-1);
  if (last?.type !== 'text') return message;
  return {
    ...message,
    content: [...content.slice(0, -1), { ...last, cache_control: control }],
  } as OpenAI.Chat.ChatCompletionMessageParam;
}
