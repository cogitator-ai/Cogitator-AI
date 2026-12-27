/**
 * Anthropic LLM Backend
 */

import Anthropic from '@anthropic-ai/sdk';
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  ChatUsage,
  ToolCall,
  ToolCallReplayState,
  ToolSchema,
  ToolChoice,
  Message,
  MessageContent,
  ContentPart,
} from '@cogitator-ai/types';
import { BaseLLMBackend } from './base';
import {
  llmStreamCutOff,
  LLMError,
  abortReason,
  wrapSDKError,
  type LLMErrorContext,
} from './errors';
import {
  isBlankAnswer,
  finishRunsTools,
  normalizeTurn,
  parseToolCallArguments,
  toolCallArguments,
  type ToolCallArguments,
} from './turn';
import {
  promptCacheMarks,
  splitSystemPrompt,
  type CacheControl,
  type PromptCacheMarks,
} from './prompt-cache';
import {
  createWarnOnce,
  forcedToolChoiceInstruction,
  jsonOutputInstruction,
  mapClaudeStopReason,
  resolveClaudeSampling,
  supportsAsyncTools,
  supportsForcedToolChoice,
  supportsNativeStructuredOutput,
  supportsMemoryTool,
} from './claude-models';
import { toClaudeStrictJsonSchema } from './claude-json-schema';
import { claudeThinkingParams, isThinkingReplayError, toThinkingItem } from './anthropic-thinking';
import {
  ANTHROPIC_WAIT_TOOL,
  withLateToolResults,
  type SentMessage,
} from './anthropic-async-tools';
import { planThinkingReplay, ThinkingRecorder, type ThinkingReplay } from './thinking-replay';
import { getLogger } from '../logger';

interface AnthropicConfig {
  apiKey: string;
  /** The API base (default `https://api.anthropic.com`, or `ANTHROPIC_BASE_URL` when set). */
  baseUrl?: string;
  /**
   * Headers sent with every request, on top of the key in `X-Api-Key`. They replace that header,
   * `Authorization` and `anthropic-version` when they name them.
   */
  headers?: Record<string, string>;
  /** Retries the provider's SDK makes on its own; leave unset for the SDK default. The runtime passes 0 and retries itself. */
  maxRetries?: number;
}

const JSON_RESPONSE_TOOL = '__json_response';

/** The last API version that takes `temperature` and `top_p`, on the Claude models before 4.7 */
const SAMPLING_API_VERSION = '2023-06-01';

/** The SDK types only the current API version, which has no sampling parameters */
type SampledParams = Anthropic.MessageCreateParamsNonStreaming & {
  temperature?: number;
  top_p?: number;
};

interface AnthropicToolInput {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
}

export class AnthropicBackend extends BaseLLMBackend {
  static readonly DEFAULT_MODEL = 'claude-sonnet-5-5';

  readonly provider = 'anthropic' as const;
  private client: Anthropic;
  /** Whether the config names the API version, which every request then keeps */
  private readonly versionPinned: boolean;
  private readonly warnOnce = createWarnOnce();

  constructor(config: AnthropicConfig) {
    super();
    this.versionPinned = new Headers(config.headers).has('anthropic-version');
    this.client = new Anthropic({
      apiKey: config.apiKey,
      maxRetries: config.maxRetries,
      ...(config.baseUrl && { baseURL: config.baseUrl }),
      defaultHeaders: { 'X-Api-Key': config.apiKey, Authorization: null, ...config.headers },
    });
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const model = this.resolveModel(request.model);
    const ctx: LLMErrorContext = { provider: this.provider, model, endpoint: this.client.baseURL };

    let recorder = new ThinkingRecorder();
    const send = (replayThinking: boolean) => {
      const { params, thinking } = this.buildParams(request, model, replayThinking);
      recorder = thinking.recorder();
      return this.client.messages.create(params, ...this.requestOptions(request, params));
    };

    let response: Anthropic.Message;
    try {
      response = await send(true).catch((error: unknown) => {
        if (!isThinkingReplayError(error)) throw error;
        this.warnThinkingRefused(model);
        return send(false);
      });
    } catch (e) {
      throw abortReason(request.signal) ?? this.wrapAnthropicError(e, ctx);
    }

    const toolCalls: ToolCall[] = [];
    let content = '';
    let reasoning = '';
    let jsonSchemaResponse: Record<string, unknown> | null = null;

    for (const block of response.content) {
      if (block.type === 'text') {
        content += block.text;
        recorder.text(block.text);
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        if (block.type === 'thinking') reasoning += block.thinking;
        recorder.thinking(toThinkingItem(block));
      } else if (block.type === 'tool_use') {
        if (block.name === JSON_RESPONSE_TOOL) {
          jsonSchemaResponse = block.input as Record<string, unknown>;
        } else {
          const call: ToolCall = {
            id: block.id,
            name: block.name,
            arguments: block.input as Record<string, unknown>,
          };
          const replay = recorder.replayOf(call);
          toolCalls.push({ ...call, ...(replay && { replay }) });
        }
      }
    }

    if (jsonSchemaResponse) {
      content = JSON.stringify(jsonSchemaResponse);
    }

    return normalizeTurn({
      id: response.id,
      content,
      toolCalls,
      finishReason: mapClaudeStopReason(response.stop_reason),
      usage: toChatUsage(response.usage, response.usage.output_tokens),
      ...(reasoning && { reasoning }),
    });
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<ChatStreamChunk> {
    const model = this.resolveModel(request.model);
    const ctx: LLMErrorContext = { provider: this.provider, model, endpoint: this.client.baseURL };

    let recorder = new ThinkingRecorder();
    const open = (replayThinking: boolean) => {
      const { params, thinking } = this.buildParams(request, model, replayThinking);
      recorder = thinking.recorder();
      return this.client.messages.stream(params, ...this.requestOptions(request, params));
    };

    const id = this.generateId();
    const toolUses: StreamedToolUse[] = [];
    let currentToolUse: StreamedToolUse | null = null;
    let currentThinking: { thinking: string; signature: string } | null = null;
    let currentText = '';
    let startUsage: Anthropic.Usage | null = null;
    let outputTokens = 0;
    let streamStopReason: string | null = null;
    let complete = false;

    try {
      for await (const event of this.streamEvents(open, model)) {
        if (event.type === 'message_start') {
          startUsage = event.message.usage;
        } else if (event.type === 'content_block_start') {
          const block = event.content_block;
          if (block.type === 'tool_use') {
            currentToolUse = { id: block.id, name: block.name, inputJson: '' };
            if (block.name !== JSON_RESPONSE_TOOL) {
              yield {
                id,
                delta: {
                  toolInput: [{ type: 'start', toolCallId: block.id, toolName: block.name }],
                },
              };
            }
          } else if (block.type === 'thinking') {
            currentThinking = { thinking: block.thinking, signature: block.signature };
          } else if (block.type === 'redacted_thinking') {
            recorder.thinking(toThinkingItem(block));
          }
        } else if (event.type === 'content_block_delta') {
          const delta = event.delta;
          if (delta.type === 'text_delta') {
            currentText += delta.text;
            yield { id, delta: { content: delta.text } };
          } else if (delta.type === 'input_json_delta' && currentToolUse) {
            currentToolUse.inputJson += delta.partial_json;
            if (delta.partial_json && currentToolUse.name !== JSON_RESPONSE_TOOL) {
              yield {
                id,
                delta: {
                  toolInput: [
                    { type: 'delta', toolCallId: currentToolUse.id, delta: delta.partial_json },
                  ],
                },
              };
            }
          } else if (delta.type === 'thinking_delta' && currentThinking) {
            currentThinking.thinking += delta.thinking;
            if (delta.thinking) yield { id, delta: { reasoning: delta.thinking } };
          } else if (delta.type === 'signature_delta' && currentThinking) {
            currentThinking.signature += delta.signature;
          }
        } else if (event.type === 'content_block_stop') {
          if (currentThinking) {
            recorder.thinking({ type: 'thinking', ...currentThinking });
            currentThinking = null;
          } else if (currentText) {
            recorder.text(currentText);
            currentText = '';
          } else if (currentToolUse) {
            const { id: callId, name, inputJson } = currentToolUse;
            const call = { id: callId, name, ...toolCallArguments(inputJson) };
            toolUses.push({ ...currentToolUse, replay: recorder.replayOf(call) });
            if (currentToolUse.name !== JSON_RESPONSE_TOOL) {
              yield {
                id,
                delta: { toolInput: [{ type: 'end', toolCallId: currentToolUse.id }] },
              };
            }
            currentToolUse = null;
          }
        } else if (event.type === 'message_delta') {
          outputTokens = event.usage.output_tokens;
          const stopReason = (event as { delta?: { stop_reason?: string | null } }).delta
            ?.stop_reason;
          if (stopReason) {
            streamStopReason = stopReason;
          }
        } else if (event.type === 'message_stop') {
          complete = true;
          const finishReason = mapClaudeStopReason(streamStopReason);
          const runsTools = finishRunsTools(finishReason);
          const jsonResponse = toolUses.find((use) => use.name === JSON_RESPONSE_TOOL);
          if (jsonResponse) {
            const content = runsTools
              ? JSON.stringify(parseToolCallArguments(jsonResponse.inputJson, ctx))
              : jsonResponse.inputJson;
            if (content) yield { id, delta: { content } };
          }

          const toolCalls = runsTools
            ? toolUses
                .filter((use) => use.name !== JSON_RESPONSE_TOOL)
                .map((use) => toToolCall(use, toolCallArguments(use.inputJson)))
            : [];
          const end = normalizeTurn({ finishReason, toolCalls });
          yield {
            id,
            delta: { toolCalls: end.toolCalls },
            finishReason: end.finishReason,
            usage: startUsage
              ? toChatUsage(startUsage, outputTokens)
              : { inputTokens: 0, outputTokens, totalTokens: outputTokens },
          };
        }
      }
    } catch (e) {
      throw (
        abortReason(request.signal) ?? (e instanceof LLMError ? e : this.wrapAnthropicError(e, ctx))
      );
    }
    const aborted = abortReason(request.signal);
    if (aborted) throw aborted;
    if (!complete) throw llmStreamCutOff(ctx);
  }

  /**
   * The events of the stream `open` starts. When the API refuses the thinking blocks sent back,
   * which it does before the first event, the request goes out once more without them.
   */
  private async *streamEvents(
    open: (replayThinking: boolean) => AsyncIterable<Anthropic.MessageStreamEvent>,
    model: string
  ): AsyncGenerator<Anthropic.MessageStreamEvent> {
    let started = false;
    try {
      for await (const event of open(true)) {
        started = true;
        yield event;
      }
      return;
    } catch (error) {
      if (started || !isThinkingReplayError(error)) throw error;
    }
    this.warnThinkingRefused(model);
    yield* open(false);
  }

  private warnThinkingRefused(model: string): void {
    this.warnOnce(
      `thinking-replay:${model}`,
      'Anthropic rejected replayed thinking blocks; retrying without them',
      { provider: this.provider, model }
    );
  }

  /**
   * Request parameters shared by `chat` and `chatStream`, and the thinking blocks they send back:
   * those of the current tool loop the model still accepts, see `planThinkingReplay`.
   */
  private buildParams(
    request: ChatRequest,
    model: string,
    replayThinking: boolean
  ): { params: SampledParams; thinking: ThinkingReplay } {
    const { tools, toolChoice, systemSuffix, outputConfig } = this.prepareJsonMode(request, model);

    const allTools: Anthropic.ToolUnion[] = [
      ...(request.tools?.map((t) => anthropicTool(t, model)) ?? []),
      ...tools,
    ];

    const conversation = withLateToolResults(request, model);
    const system = this.buildSystemPrompt(this.systemText(request.messages), systemSuffix);
    const replayed = planThinkingReplay({
      model,
      system: system ?? '',
      tools: allTools,
      messages: conversation,
      replay: replayThinking,
    });
    if (replayed.leftOut > 0) {
      getLogger().debug('Left out thinking from before the conversation changed', {
        provider: this.provider,
        model,
        blocks: replayed.leftOut,
      });
    }
    const { messages, breakpoints } = this.convertMessages(conversation, replayed);

    const reasoning = claudeThinkingParams(model, request.reasoning, request.maxTokens ?? 4096);
    const forcedTool = toolChoice?.type === 'tool' || toolChoice?.type === 'any';
    const thinking = reasoning.budgetThinking && forcedTool ? undefined : reasoning.thinking;
    if (thinking !== reasoning.thinking) {
      this.warnOnce(
        `thinking-forced-tool:${model}`,
        `${model} cannot think while a tool is forced; this request runs without thinking`,
        { provider: this.provider, model }
      );
    }
    const budgetThinking = thinking?.type === 'enabled';
    const effort = reasoning.effort ?? outputConfig?.effort ?? undefined;
    const config: Anthropic.OutputConfig | undefined =
      outputConfig || effort ? { ...outputConfig, ...(effort && { effort }) } : undefined;

    const cacheMarks = promptCacheMarks(request);
    if (cacheMarks) {
      for (const at of breakpoints) markCacheEnd(messages[at], cacheMarks.control);
    }
    const params: SampledParams = {
      model,
      system: this.systemParam(system, cacheMarks),
      messages,
      tools: allTools.length > 0 ? allTools : undefined,
      tool_choice: toolChoice,
      max_tokens: budgetThinking ? reasoning.maxTokens : (request.maxTokens ?? 4096),
      ...(budgetThinking ? {} : this.buildSamplingParams(model, request)),
      stop_sequences: request.stop,
      ...(thinking && { thinking }),
      ...(config && { output_config: config }),
      ...(cacheMarks?.conversation && { cache_control: cacheMarks.control }),
    };
    return { params, thinking: replayed };
  }

  /**
   * The system prompt as Anthropic takes it: plain text, or two text blocks when caching marks
   * the end of its stable start (the agent's instructions), so runs with different input read
   * that part from the cache while what the run added after it stays unmarked.
   */
  private systemParam(
    system: string | undefined,
    marks: PromptCacheMarks | undefined
  ): string | Anthropic.TextBlockParam[] | undefined {
    if (!system || !marks?.systemPrefix) return system;
    const split = splitSystemPrompt(system, marks.systemPrefix);
    if (!split) return system;
    return [
      { type: 'text', text: split.stable, cache_control: marks.control },
      ...(split.rest.trim() ? [{ type: 'text' as const, text: split.rest }] : []),
    ];
  }

  private buildSystemPrompt(system: string, suffix: string): string | undefined {
    const combined = [system, suffix].filter((part) => part.length > 0).join('\n\n');
    return combined.length > 0 ? combined : undefined;
  }

  private systemText(messages: Message[]): string {
    return messages
      .filter((message) => message.role === 'system')
      .map((message) => this.getTextContent(message.content))
      .filter((text) => text.length > 0)
      .join('\n\n');
  }

  private convertMessages(
    messages: readonly SentMessage[],
    thinking: ThinkingReplay
  ): {
    messages: Anthropic.MessageParam[];
    /** The converted messages that end at a `cacheBreakpoint` */
    breakpoints: number[];
  } {
    const anthropicMessages: Anthropic.MessageParam[] = [];
    const breakpoints = new Set<number>();

    for (const m of messages) {
      switch (m.role) {
        case 'system':
          break;
        case 'user':
          anthropicMessages.push({
            role: 'user',
            content: this.convertContent(m.content),
          });
          break;
        case 'assistant':
          if (isBlankAnswer(m)) break;
          anthropicMessages.push({
            role: 'assistant',
            content: this.convertAssistantContent(m, thinking),
          });
          break;
        case 'tool': {
          const toolResult: Anthropic.ToolResultBlockParam = {
            type: 'tool_result',
            tool_use_id: m.toolCallId ?? '',
            content: this.convertToolResultContent(m.content),
            ...(m.toolStatus && { status: m.toolStatus }),
          };
          const previous = anthropicMessages[anthropicMessages.length - 1];
          if (
            previous?.role === 'user' &&
            Array.isArray(previous.content) &&
            previous.content.length > 0 &&
            previous.content.every((block) => block.type === 'tool_result')
          ) {
            previous.content.push(toolResult);
          } else {
            anthropicMessages.push({ role: 'user', content: [toolResult] });
          }
          break;
        }
      }
      if (m.cacheBreakpoint && m.role !== 'system' && anthropicMessages.length > 0) {
        breakpoints.add(anthropicMessages.length - 1);
      }
    }

    return {
      messages: anthropicMessages,
      breakpoints: [...breakpoints],
    };
  }

  private convertToolResultContent(
    content: MessageContent
  ): string | Anthropic.ToolResultBlockParam['content'] {
    if (typeof content === 'string') return content;
    return content.map((part) => this.convertContentPart(part));
  }

  private convertContent(content: MessageContent): string | Anthropic.ContentBlockParam[] {
    if (typeof content === 'string') {
      return content;
    }

    return content.map((part) => this.convertContentPart(part));
  }

  /**
   * An assistant turn: its text, then each tool call preceded by the thinking
   * blocks that go back with it. The first call's thinking leads the turn, as
   * the API expects.
   */
  private convertAssistantContent(
    message: Message,
    thinking: ThinkingReplay
  ): string | Anthropic.ContentBlockParam[] {
    const content = this.convertContent(message.content);
    const toolCalls = (message as Message & { toolCalls?: ToolCall[] }).toolCalls;
    if (!toolCalls || toolCalls.length === 0) {
      return content;
    }

    const text: Anthropic.ContentBlockParam[] =
      typeof content === 'string' ? (content ? [{ type: 'text', text: content }] : []) : content;
    const [first, ...rest] = toolCalls.map((tc) => ({
      thinking: thinking.blocksOf(tc),
      toolUse: { type: 'tool_use' as const, id: tc.id, name: tc.name, input: tc.arguments },
    }));

    return [
      ...first.thinking,
      ...text,
      first.toolUse,
      ...rest.flatMap((call) => [...call.thinking, call.toolUse]),
    ];
  }

  private convertContentPart(
    part: ContentPart
  ): Anthropic.TextBlockParam | Anthropic.ImageBlockParam {
    switch (part.type) {
      case 'text':
        return { type: 'text', text: part.text };
      case 'image_url':
        return {
          type: 'image',
          source: {
            type: 'url',
            url: part.image_url.url,
          },
        };
      case 'image_base64':
        return {
          type: 'image',
          source: {
            type: 'base64',
            media_type: part.image_base64.media_type,
            data: part.image_base64.data,
          },
        };
    }
  }

  private getTextContent(content: MessageContent): string {
    if (typeof content === 'string') {
      return content;
    }
    return content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text)
      .join(' ');
  }

  private resolveModel(model: string): string {
    const trimmed = model.trim();
    return trimmed.length > 0 ? trimmed : AnthropicBackend.DEFAULT_MODEL;
  }

  private buildSamplingParams(
    model: string,
    request: ChatRequest
  ): Pick<SampledParams, 'temperature' | 'top_p'> {
    const { temperature, topP } = resolveClaudeSampling(model, {
      temperature: request.temperature,
      topP: request.topP,
    });
    return {
      ...(temperature !== undefined && { temperature }),
      ...(topP !== undefined && { top_p: topP }),
    };
  }

  /** The SDK options of a request, if any: its signal and the API version sampling parameters need */
  private requestOptions(
    request: ChatRequest,
    params: SampledParams
  ): [options?: Anthropic.RequestOptions] {
    const sampled = params.temperature !== undefined || params.top_p !== undefined;
    const oldVersion = sampled && !this.versionPinned;
    if (!request.signal && !oldVersion) return [];
    return [
      {
        ...(request.signal && { signal: request.signal }),
        ...(oldVersion && { headers: { 'anthropic-version': SAMPLING_API_VERSION } }),
      },
    ];
  }

  private prepareJsonMode(
    request: ChatRequest,
    model: string
  ): {
    tools: Array<{ name: string; description: string; input_schema: AnthropicToolInput }>;
    toolChoice: Anthropic.MessageCreateParams['tool_choice'];
    systemSuffix: string;
    outputConfig?: Anthropic.OutputConfig;
  } {
    const format = request.responseFormat;

    if (!format || format.type === 'text' || format.type === 'json_object') {
      const { toolChoice, instruction } = this.convertToolChoice(request.toolChoice, model);
      const jsonInstruction = format?.type === 'json_object' ? jsonOutputInstruction() : '';
      return {
        tools: [],
        toolChoice,
        systemSuffix: [instruction, jsonInstruction].filter((part) => part.length > 0).join('\n\n'),
      };
    }

    const { jsonSchema } = format;

    if (supportsNativeStructuredOutput(model)) {
      const { toolChoice, instruction } = this.convertToolChoice(request.toolChoice, model);
      const schema = toClaudeStrictJsonSchema(jsonSchema.schema);
      if (jsonSchema.description && typeof schema.description !== 'string') {
        schema.description = jsonSchema.description;
      }
      return {
        tools: [],
        toolChoice,
        systemSuffix: instruction,
        outputConfig: { format: { type: 'json_schema', schema } },
      };
    }

    if (request.tools?.length) {
      const { toolChoice, instruction } = this.convertToolChoice(request.toolChoice, model);
      return {
        tools: [],
        toolChoice,
        systemSuffix: [instruction, jsonOutputInstruction(jsonSchema.schema)]
          .filter((part) => part.length > 0)
          .join('\n\n'),
      };
    }

    const schema = jsonSchema.schema;
    const inputSchema: AnthropicToolInput = {
      ...schema,
      type: 'object',
      properties: (schema.properties ?? {}) as Record<string, unknown>,
      required: schema.required as string[] | undefined,
    };

    const jsonSchemaTool = {
      name: JSON_RESPONSE_TOOL,
      description: jsonSchema.description ?? 'Respond with structured JSON data',
      input_schema: inputSchema,
    };

    return {
      tools: [jsonSchemaTool],
      toolChoice: { type: 'tool' as const, name: JSON_RESPONSE_TOOL },
      systemSuffix: '',
    };
  }

  /**
   * Map a provider-neutral tool choice to Anthropic's `tool_choice`. Models that
   * reject forced tool use (Claude Opus 5.5, Sonnet 5.5, Fable 5.1, Mythos 5.1 and
   * later) get `auto` plus a system-prompt instruction naming the required tool,
   * and a one-time warning is logged per model and choice kind.
   */
  private convertToolChoice(
    choice: ToolChoice | undefined,
    model: string
  ): { toolChoice: Anthropic.MessageCreateParams['tool_choice']; instruction: string } {
    if (!choice) return { toolChoice: undefined, instruction: '' };

    if (choice === 'auto') return { toolChoice: { type: 'auto' }, instruction: '' };
    if (choice === 'none') return { toolChoice: { type: 'none' }, instruction: '' };

    const toolName = choice === 'required' ? undefined : choice.function.name;
    if (supportsForcedToolChoice(model)) {
      return {
        toolChoice: toolName ? { type: 'tool', name: toolName } : { type: 'any' },
        instruction: '',
      };
    }

    this.warnOnce(
      `forced-tool-choice:${model}:${toolName ? 'tool' : 'any'}`,
      `${model} does not support forced tool use; falling back to tool_choice "auto" with a system-prompt instruction`,
      { provider: this.provider, model, requested: toolName ?? 'required' }
    );
    return { toolChoice: { type: 'auto' }, instruction: forcedToolChoiceInstruction(toolName) };
  }

  private wrapAnthropicError(error: unknown, ctx: LLMErrorContext): LLMError {
    return wrapSDKError(error, ctx);
  }
}

/** A `tool_use` block of a stream, kept as raw JSON until the turn's stop reason is known. */
interface StreamedToolUse {
  id: string;
  name: string;
  inputJson: string;
  /** Its thinking, known once the call is complete */
  replay?: ToolCallReplayState;
}

/** Anthropic's memory tool, which only some Claude models take */
const MEMORY_TOOL_TYPE = 'memory_20250818';

/** Whether `model` takes the tool type `type` of Anthropic's catalog */
function takesToolType(type: string, model: string): boolean {
  if (type === MEMORY_TOOL_TYPE) return supportsMemoryTool(model);
  if (type === ANTHROPIC_WAIT_TOOL) return supportsAsyncTools(model);
  return true;
}

/**
 * A tool as Anthropic takes it: its type in Anthropic's own catalog when it has one and the model
 * takes it, such as the memory tool on Claude 4 and later, which the model knows from its
 * training, else its name, description and schema
 */
function anthropicTool(t: ToolSchema, model: string): Anthropic.ToolUnion {
  const type = t.providerTypes?.anthropic;
  if (type !== undefined && takesToolType(type, model)) {
    return { type, name: t.name } as Anthropic.ToolUnion;
  }
  return {
    name: t.name,
    description: t.description,
    input_schema: t.parameters as AnthropicToolInput,
  };
}

function toToolCall(use: StreamedToolUse, args: ToolCallArguments): ToolCall {
  return {
    id: use.id,
    name: use.name,
    ...args,
    ...(use.replay && { replay: use.replay }),
  };
}

/**
 * Anthropic reports uncached input apart from cache reads and writes; the
 * total input is their sum.
 */
function toChatUsage(usage: Anthropic.Usage, outputTokens: number): ChatUsage {
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const cacheWrite1h = Math.min(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0, cacheWrite);
  const inputTokens = usage.input_tokens + cacheRead + cacheWrite;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(cacheRead > 0 && { cachedInputTokens: cacheRead }),
    ...(cacheWrite > 0 && { cacheWriteTokens: cacheWrite }),
    ...(cacheWrite1h > 0 && { cacheWrite1hTokens: cacheWrite1h }),
  };
}

/**
 * Marks the end of `message` as a cache breakpoint: its last content block carries the cache
 * control, a plain text message becomes one text block for it
 */
function markCacheEnd(message: Anthropic.MessageParam | undefined, control: CacheControl): void {
  if (!message) return;
  if (typeof message.content === 'string') {
    message.content = [{ type: 'text', text: message.content, cache_control: control }];
    return;
  }
  const last = message.content.at(-1);
  if (last && last.type !== 'thinking' && last.type !== 'redacted_thinking') {
    last.cache_control = control;
  }
}
