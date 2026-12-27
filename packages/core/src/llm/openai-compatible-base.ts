import OpenAI from 'openai';
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  ChatUsage,
  ToolCall,
  ToolChoice,
  Message,
  LLMResponseFormat,
  MessageContent,
  ContentPart,
  ToolInputStreamPart,
} from '@cogitator-ai/types';
import { BaseLLMBackend } from './base';
import { ToolInputStream } from './tool-input';
import {
  llmStreamCutOff,
  LLMError,
  abortReason,
  wrapSDKError,
  llmInvalidResponse,
  providerErrorIn,
  type LLMErrorContext,
} from './errors';
import { jsonInstruction, withSystemInstruction } from './json-instruction';
import type { CacheControl } from './prompt-cache';
import {
  OPENAI_COMPATIBLE_PROFILES,
  reasoningEffortFor,
  type ResolvedOpenAICompatibleProfile,
} from './openai-profiles';
import {
  finishRunsTools,
  normalizeTurn,
  parseToolCallArguments,
  toolCallArguments,
  type TurnEnd,
} from './turn';

/** The prompt cache marking a request carries, see `OpenAICompatibleBackend.promptCacheParams`. */

/**
 * Converted messages that end at a `Message.cacheBreakpoint`, for a server that takes cache
 * marks in message content to mark them
 */
export const cacheBreakpoints = new WeakSet<OpenAI.Chat.ChatCompletionMessageParam>();

export interface PromptCacheParams {
  cache_control?: CacheControl;
}

export abstract class OpenAICompatibleBackend extends BaseLLMBackend {
  protected abstract client: OpenAI;

  /**
   * The request fields the server understands: the field of the output token limit, whether
   * streams ask for usage, which reasoning efforts it takes. Servers differ, and some reject a
   * field they do not know, so a request carries only what the server takes.
   */
  protected readonly profile: ResolvedOpenAICompatibleProfile = OPENAI_COMPATIBLE_PROFILES.generic;

  /**
   * Whether `model` is an OpenAI reasoning model (o-series, GPT-5 and later), which rejects
   * `temperature` and `top_p` and takes only `max_completion_tokens`. OpenAI-compatible servers
   * host other models, so the base answers no.
   */
  protected isReasoningModel(_model: string): boolean {
    return false;
  }

  /**
   * Request fields that mark the prompt for the server's prompt cache, when the server and the
   * model need marking (Claude through OpenRouter takes Anthropic's top-level `cache_control`).
   * OpenAI and most OpenAI-compatible servers cache on their own, so the base adds none.
   */
  protected promptCacheParams(_request: ChatRequest, _model: string): PromptCacheParams {
    return {};
  }

  /**
   * The messages with the server's prompt cache breakpoints placed in them, for servers that
   * take them in message content (Claude through OpenRouter). The base leaves them as they are.
   */
  protected markPromptCache(
    messages: OpenAI.Chat.ChatCompletionMessageParam[],
    _request: ChatRequest,
    _model: string
  ): OpenAI.Chat.ChatCompletionMessageParam[] {
    return messages;
  }

  /**
   * The parameters `chat` and `chatStream` share. Reasoning models get no sampling parameters,
   * whatever the agent sets (its default `temperature` included), and `max_completion_tokens`.
   */
  private requestParams(request: ChatRequest, model: string) {
    const reasoning = this.isReasoningModel(model);
    const maxTokensField = reasoning ? 'max_completion_tokens' : this.profile.maxTokensField;
    const effort = reasoningEffortFor(this.profile, request.reasoning?.effort);
    const { messages, response_format } = this.structuredOutput(request);
    return {
      model,
      messages: this.markPromptCache(messages, request, model),
      response_format,
      tools: request.tools?.length
        ? request.tools.map((t) => ({
            type: 'function' as const,
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }))
        : undefined,
      tool_choice: request.tools?.length ? this.convertToolChoice(request.toolChoice) : undefined,
      ...(!reasoning && { temperature: request.temperature, top_p: request.topP }),
      ...(maxTokensField === 'max_completion_tokens'
        ? { max_completion_tokens: request.maxTokens }
        : { max_tokens: request.maxTokens }),
      stop: request.stop,
      ...(effort && { reasoning_effort: effort }),
      ...this.promptCacheParams(request, model),
    };
  }

  protected resolveModel(request: ChatRequest): string {
    return request.model;
  }

  /**
   * Whether the server enforces `response_format` while tools are offered and still lets the
   * model call them. The official OpenAI API does. Many OpenAI-compatible providers do not: they
   * force JSON from the first turn, so the model stops calling tools, or ignore the schema. For
   * those the schema goes into the system prompt instead, which their models follow reliably.
   */
  protected supportsResponseFormatWithTools(): boolean {
    return false;
  }

  /** The messages and `response_format` for a request, moving the schema into the prompt when needed. */
  private structuredOutput(request: ChatRequest): {
    messages: OpenAI.Chat.ChatCompletionMessageParam[];
    response_format: OpenAI.Chat.ChatCompletionCreateParams['response_format'];
  } {
    const format = request.responseFormat;
    const viaPrompt =
      format !== undefined &&
      format.type !== 'text' &&
      (request.tools?.length ?? 0) > 0 &&
      !this.supportsResponseFormatWithTools();
    if (!viaPrompt) {
      return {
        messages: this.convertMessages(request.messages),
        response_format: this.convertResponseFormat(format),
      };
    }
    const schema = format.type === 'json_schema' ? format.jsonSchema.schema : undefined;
    return {
      messages: this.convertMessages(
        withSystemInstruction(request.messages, jsonInstruction(schema))
      ),
      response_format: undefined,
    };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const model = this.resolveModel(request);
    const ctx: LLMErrorContext = {
      provider: this.provider,
      model,
      endpoint: this.client.baseURL,
    };

    let response: OpenAI.Chat.ChatCompletion;
    try {
      const params = this.requestParams(request, model);

      response = request.signal
        ? await this.client.chat.completions.create(params, { signal: request.signal })
        : await this.client.chat.completions.create(params);
    } catch (e) {
      throw abortReason(request.signal) ?? this.wrapAPIError(e, ctx);
    }

    const failure = providerErrorIn(response, ctx);
    if (failure) throw failure;
    const choice = Array.isArray(response.choices) ? response.choices[0] : undefined;
    if (!choice) {
      throw llmInvalidResponse(ctx, `No choices in ${this.provider} response`);
    }
    const message = choice.message;
    const refusal = refusalOf(message);
    const finishReason = refusal ? 'refusal' : this.mapFinishReason(choice.finish_reason);

    const toolCalls: ToolCall[] | undefined = finishRunsTools(finishReason)
      ? message.tool_calls
          ?.filter((tc): tc is typeof tc & { type: 'function' } => tc.type === 'function')
          .map((tc) => ({
            id: tc.id,
            name: tc.function.name,
            ...toolCallArguments(tc.function.arguments),
          }))
      : undefined;

    const reasoning = reasoningTextOf(message);
    return normalizeTurn({
      id: response.id,
      content: message.content || refusal || '',
      toolCalls: toolCalls && this.withReasoning(toolCalls, reasoning ?? ''),
      finishReason,
      usage: toChatUsage(response.usage),
      ...(reasoning && { reasoning }),
    });
  }

  /**
   * The stream of a turn. One that ends with neither a `finish_reason` nor the usage that closes
   * a whole stream was cut off on the way and fails, since half an answer looks like a whole one.
   * A server that sends the usage but never a reason has finished its turn.
   */
  async *chatStream(request: ChatRequest): AsyncGenerator<ChatStreamChunk> {
    const model = this.resolveModel(request);
    const ctx: LLMErrorContext = {
      provider: this.provider,
      model,
      endpoint: this.client.baseURL,
    };

    let stream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>;
    try {
      const params = {
        ...this.requestParams(request, model),
        stream: true as const,
        ...(this.profile.streamUsage && { stream_options: { include_usage: true } }),
      };

      stream = request.signal
        ? await this.client.chat.completions.create(params, { signal: request.signal })
        : await this.client.chat.completions.create(params);
    } catch (e) {
      throw abortReason(request.signal) ?? this.wrapAPIError(e, ctx);
    }

    const toolInputs = new ToolInputStream();
    let refused = false;
    let finished = false;
    let usageChunk: string | undefined;
    let reasoning = '';

    for await (const chunk of this.guardStream(stream, request.signal, (error) =>
      this.wrapAPIError(error, ctx)
    )) {
      const failure = providerErrorIn(chunk, ctx);
      if (failure) throw failure;
      const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;

      if (choice?.finish_reason) finished = true;
      if (!choice && chunk.usage) {
        usageChunk = chunk.id;
        yield { id: chunk.id, delta: {}, usage: toChatUsage(chunk.usage) };
        continue;
      }

      if (!choice) continue;

      const delta = choice.delta;
      const usage = chunk.usage ? toChatUsage(chunk.usage) : undefined;
      const reasoningDelta = reasoningTextOf(delta);
      const refusalDelta = refusalOf(delta);
      if (refusalDelta) refused = true;
      if (reasoningDelta) reasoning += reasoningDelta;

      const toolInput: ToolInputStreamPart[] = [];
      for (const tc of delta.tool_calls ?? []) {
        toolInput.push(
          ...toolInputs.endOthers(tc.index),
          ...toolInputs.piece(tc.index, {
            ...(tc.id && { id: tc.id }),
            ...(tc.function?.name && { name: tc.function.name }),
            ...(tc.function?.arguments && { arguments: tc.function.arguments }),
          })
        );
      }

      const content = (delta.content ?? '') + (refusalDelta ?? '');
      const reason = choice.finish_reason
        ? refused
          ? 'refusal'
          : this.mapFinishReason(choice.finish_reason)
        : undefined;
      if (reason && finishRunsTools(reason)) toolInput.push(...toolInputs.endAll());
      const end = reason ? this.streamEnd(reason, toolInputs, reasoning) : undefined;

      yield {
        id: chunk.id,
        delta: {
          content: content || undefined,
          ...(reasoningDelta && { reasoning: reasoningDelta }),
          toolCalls: end?.toolCalls,
          ...(toolInput.length > 0 && { toolInput }),
        },
        finishReason: end?.finishReason,
        ...(usage ? { usage } : {}),
      };
    }
    if (finished) return;
    if (usageChunk === undefined) throw llmStreamCutOff(ctx);
    const end = this.streamEnd(refused ? 'refusal' : 'stop', toolInputs, reasoning);
    yield { id: usageChunk, delta: { toolCalls: end.toolCalls }, finishReason: end.finishReason };
  }

  /**
   * The end of a streamed turn: the calls assembled from the deltas, their arguments parsed only
   * when the turn may run tools, so a call cut off at the token limit is dropped, not misread.
   */
  private streamEnd(
    reason: ChatResponse['finishReason'],
    calls: ToolInputStream,
    reasoning: string
  ): TurnEnd {
    const toolCalls = finishRunsTools(reason)
      ? calls.entries().map((call) => ({
          id: call.id,
          name: call.name,
          ...toolCallArguments(call.arguments),
        }))
      : [];
    return normalizeTurn({
      finishReason: reason,
      toolCalls: this.withReasoning(toolCalls, reasoning),
    });
  }

  /**
   * Chat Completions takes only text in tool messages, so the images of tool
   * results follow the tool messages of their turn in one user message.
   */
  protected convertMessages(messages: Message[]): OpenAI.Chat.ChatCompletionMessageParam[] {
    const converted: OpenAI.Chat.ChatCompletionMessageParam[] = [];
    let toolImages: OpenAI.Chat.ChatCompletionContentPart[] = [];
    const flushToolImages = () => {
      if (toolImages.length === 0) return;
      converted.push({
        role: 'user',
        content: [
          { type: 'text', text: 'Images returned by the tool calls above:' },
          ...toolImages,
        ],
      });
      toolImages = [];
    };

    for (const m of messages) {
      if (m.role !== 'tool') flushToolImages();
      switch (m.role) {
        case 'system':
          converted.push({ role: 'system', content: this.getTextContent(m.content) });
          break;
        case 'user':
          converted.push({ role: 'user', content: this.convertContent(m.content) });
          break;
        case 'assistant': {
          const assistantMsg: OpenAI.Chat.ChatCompletionAssistantMessageParam = {
            role: 'assistant' as const,
            content: this.getTextContent(m.content),
          };
          const toolCalls = (m as Message & { toolCalls?: ToolCall[] }).toolCalls;
          if (this.profile.replayReasoning) {
            Object.assign(assistantMsg, { reasoning_content: reasoningBefore(toolCalls) });
          }
          if (toolCalls && toolCalls.length > 0) {
            assistantMsg.tool_calls = toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function' as const,
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments),
              },
            }));
          }
          converted.push(assistantMsg);
          break;
        }
        case 'tool':
          converted.push({
            role: 'tool',
            content: this.getTextContent(m.content),
            tool_call_id: m.toolCallId ?? '',
          });
          if (typeof m.content !== 'string') {
            toolImages.push(
              ...m.content
                .filter((part) => part.type !== 'text')
                .map((part) => this.convertContentPart(part))
            );
          }
          break;
      }
      const last = converted.at(-1);
      if (m.cacheBreakpoint && m.role !== 'system' && last) cacheBreakpoints.add(last);
    }
    flushToolImages();
    return converted;
  }

  /**
   * `calls` with the reasoning the model wrote before them on the first, for a server that wants
   * it back with the conversation (`replayReasoning`)
   */
  private withReasoning(calls: ToolCall[], reasoning: string): ToolCall[] {
    const [first, ...rest] = calls;
    if (!first || !reasoning || !this.profile.replayReasoning) return calls;
    const item = { type: REASONING_ITEM, text: reasoning };
    return [{ ...first, replay: { precedingItems: [item] } }, ...rest];
  }

  protected convertContent(
    content: MessageContent
  ): string | OpenAI.Chat.ChatCompletionContentPart[] {
    if (typeof content === 'string') {
      return content;
    }

    return content.map((part) => this.convertContentPart(part));
  }

  protected convertContentPart(part: ContentPart): OpenAI.Chat.ChatCompletionContentPart {
    switch (part.type) {
      case 'text':
        return { type: 'text', text: part.text };
      case 'image_url':
        return {
          type: 'image_url',
          image_url: {
            url: part.image_url.url,
            detail: part.image_url.detail,
          },
        };
      case 'image_base64':
        return {
          type: 'image_url',
          image_url: {
            url: `data:${part.image_base64.media_type};base64,${part.image_base64.data}`,
            ...(part.image_base64.detail && { detail: part.image_base64.detail }),
          },
        };
    }
  }

  protected getTextContent(content: MessageContent): string {
    if (typeof content === 'string') {
      return content;
    }
    return content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text)
      .join(' ');
  }

  /**
   * The provider's `finish_reason` as a Cogitator one. Whether the turn runs tools is settled by
   * `normalizeTurn` from the calls themselves, since servers differ in what they report for them.
   */
  protected mapFinishReason(reason: string | null): ChatResponse['finishReason'] {
    switch (reason) {
      case 'tool_calls':
      case 'function_call':
        return 'tool_calls';
      case 'length':
        return 'length';
      case 'content_filter':
        return 'content_filter';
      default:
        return 'stop';
    }
  }

  protected tryParseJson(str: string, ctx: LLMErrorContext): Record<string, unknown> {
    return parseToolCallArguments(str, ctx);
  }

  protected wrapAPIError(error: unknown, ctx: LLMErrorContext): LLMError {
    return wrapSDKError(error, ctx);
  }

  protected convertResponseFormat(
    format: LLMResponseFormat | undefined
  ): OpenAI.Chat.ChatCompletionCreateParams['response_format'] {
    if (!format) return undefined;

    switch (format.type) {
      case 'text':
        return { type: 'text' };
      case 'json_object':
        return { type: 'json_object' };
      case 'json_schema':
        return {
          type: 'json_schema',
          json_schema: {
            name: format.jsonSchema.name,
            description: format.jsonSchema.description,
            schema: format.jsonSchema.schema,
            strict: format.jsonSchema.strict ?? true,
          },
        };
    }
  }

  protected convertToolChoice(
    choice: ToolChoice | undefined
  ): OpenAI.Chat.ChatCompletionCreateParams['tool_choice'] {
    if (!choice) return undefined;

    if (typeof choice === 'string') {
      return choice;
    }

    return {
      type: 'function',
      function: { name: choice.function.name },
    };
  }
}

export { parseToolCallArguments };

/** Marks the reasoning text of a turn among the `ToolCall.replay.precedingItems` of its first call */
const REASONING_ITEM = 'reasoning_content';

/**
 * The reasoning kept with a turn's calls, empty when there is none, such as in a plain answer or
 * a turn of another provider: DeepSeek refuses an assistant message without the field.
 */
function reasoningBefore(calls: readonly ToolCall[] | undefined): string {
  const items = calls?.[0]?.replay?.precedingItems ?? [];
  const text = items.find((item) => item.type === REASONING_ITEM)?.text;
  return typeof text === 'string' ? text : '';
}

function toChatUsage(usage: OpenAI.CompletionUsage | null | undefined): ChatUsage {
  const cached = usage?.prompt_tokens_details?.cached_tokens;
  const cacheWrite = cacheWriteTokensOf(usage);
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens;
  const cost = reportedCost(usage);
  return {
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    totalTokens: usage?.total_tokens ?? 0,
    ...(cached ? { cachedInputTokens: cached } : {}),
    ...(cacheWrite ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning ? { reasoningTokens: reasoning } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
}

/** Prompt tokens written to the cache, as OpenRouter reports them (`prompt_tokens_details.cache_write_tokens`). */
function cacheWriteTokensOf(usage: OpenAI.CompletionUsage | null | undefined): number | undefined {
  const details = usage?.prompt_tokens_details as { cache_write_tokens?: unknown } | undefined;
  const tokens = details?.cache_write_tokens;
  return typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0 ? tokens : undefined;
}

/** The USD cost some OpenAI-compatible services add to `usage` (OpenRouter's `usage.cost`). */
function reportedCost(usage: OpenAI.CompletionUsage | null | undefined): number | undefined {
  const cost = (usage as { cost?: unknown } | null | undefined)?.cost;
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/** The refusal OpenAI attaches to a message or delta in place of content, when the model declines. */
function refusalOf(message: object): string | undefined {
  const { refusal } = message as { refusal?: unknown };
  return typeof refusal === 'string' && refusal.length > 0 ? refusal : undefined;
}

/**
 * Reasoning text OpenAI-compatible servers attach to a message or delta:
 * `reasoning_content` (DeepSeek, vLLM) or `reasoning` (Groq, OpenRouter).
 */
function reasoningTextOf(message: object): string | undefined {
  const fields = message as { reasoning_content?: unknown; reasoning?: unknown };
  const text = fields.reasoning_content ?? fields.reasoning;
  return typeof text === 'string' && text.length > 0 ? text : undefined;
}
