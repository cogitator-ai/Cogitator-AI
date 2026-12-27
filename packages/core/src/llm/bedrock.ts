/**
 * AWS Bedrock LLM Backend
 *
 * Uses AWS Bedrock's Converse API for unified chat interface.
 * Supports Claude, Llama, Mistral, Cohere, and Amazon Titan models.
 */

import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  ChatUsage,
  ToolCall,
  ToolCallReplayState,
  ToolChoice,
  Message,
  MessageContent,
  ContentPart,
  ToolSchema,
} from '@cogitator-ai/types';
import { BaseLLMBackend } from './base';
import type { LLMErrorKind } from '@cogitator-ai/types';
import {
  LLMError,
  abortReason,
  createLLMError,
  retryAfterFromHeaders,
  llmStreamCutOff,
  llmUnavailable,
  llmConfigError,
  type LLMErrorContext,
} from './errors';
import { finishRunsTools, isBlankAnswer, normalizeTurn, toolCallArguments } from './turn';
import { ToolInputStream } from './tool-input';
import {
  createWarnOnce,
  forcedToolChoiceInstruction,
  jsonOutputInstruction,
  mapClaudeStopReason,
  NO_TOOLS_INSTRUCTION,
  resolveClaudeSampling,
  supportsBedrockStructuredOutput,
  supportsForcedToolChoice,
  takesCachePoints,
} from './claude-models';
import { toClaudeStrictJsonSchema } from './claude-json-schema';
import {
  claudeThinkingParams,
  isThinkingReplayError,
  type ClaudeThinkingBlock,
  type ClaudeThinkingParams,
} from './anthropic-thinking';
import { planThinkingReplay, type ThinkingRecorder, type ThinkingReplay } from './thinking-replay';
import { getLogger } from '../logger';
import { fetchImageAsBase64 } from '../utils/image-fetch';

type DocumentType =
  null | boolean | number | string | DocumentType[] | { [key: string]: DocumentType };

interface BedrockRuntimeClientType {
  send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
}

type SystemContentBlock = { text: string } | { cachePoint: CachePoint };

interface CachePoint {
  type: 'default';
}

interface ReasoningContentBlock {
  reasoningText?: { text: string; signature?: string };
  redactedContent?: Uint8Array;
}

type ToolResultContentBlock = Pick<ContentBlock, 'text' | 'image'>;

interface ToolResultBlock {
  toolUseId: string;
  content: ToolResultContentBlock[];
}

interface ContentBlock {
  text?: string;
  image?: {
    format: 'png' | 'jpeg' | 'gif' | 'webp';
    source: { bytes: Uint8Array };
  };
  toolUse?: {
    toolUseId: string;
    name: string;
    input: unknown;
  };
  toolResult?: ToolResultBlock;
  reasoningContent?: ReasoningContentBlock;
  cachePoint?: CachePoint;
}

interface BedrockMessage {
  role: 'user' | 'assistant';
  content: ContentBlock[];
}

interface InferenceConfiguration {
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stopSequences?: string[];
}

interface ToolSpec {
  name: string;
  description?: string;
  inputSchema?: { json: DocumentType };
}

interface BedrockTool {
  toolSpec?: ToolSpec;
}

interface ToolChoiceConfig {
  auto?: Record<string, never>;
  any?: Record<string, never>;
  tool?: { name: string };
}

interface ToolConfiguration {
  tools?: BedrockTool[];
  toolChoice?: ToolChoiceConfig;
}

interface OutputConfiguration {
  textFormat?: {
    type: 'json_schema';
    structure: {
      jsonSchema: {
        schema: string;
        name?: string;
        description?: string;
      };
    };
  };
}

interface ConverseCommandInput {
  modelId: string;
  messages: BedrockMessage[];
  system?: SystemContentBlock[];
  toolConfig?: ToolConfiguration;
  inferenceConfig?: InferenceConfiguration;
  outputConfig?: OutputConfiguration;
  additionalModelRequestFields?: Record<string, unknown>;
}

interface BedrockUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}

interface ConverseCommandOutput {
  output?: {
    message?: {
      content?: ContentBlock[];
    };
  };
  stopReason?: string;
  usage?: BedrockUsage;
}

type ConverseStreamCommandInput = ConverseCommandInput;

interface StreamEvent {
  contentBlockStart?: {
    contentBlockIndex?: number;
    start?: {
      toolUse?: {
        toolUseId?: string;
        name?: string;
      };
    };
  };
  contentBlockDelta?: {
    contentBlockIndex?: number;
    delta?: {
      text?: string;
      toolUse?: {
        input?: string;
      };
      reasoningContent?: { text?: string; signature?: string; redactedContent?: Uint8Array };
    };
  };
  contentBlockStop?: {
    contentBlockIndex?: number;
  };
  messageStop?: {
    stopReason?: string;
  };
  metadata?: {
    usage?: BedrockUsage;
  };
}

interface ConverseStreamCommandOutput {
  stream?: AsyncIterable<StreamEvent>;
}

interface BedrockConfig {
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** Session token of temporary credentials, sent with the static keys */
  sessionToken?: string;
  /** Named profile from the shared AWS config files */
  profile?: string;
  /** The Bedrock Runtime endpoint, such as a VPC endpoint or a proxy (default: the region's) */
  endpoint?: string;
  /** Retries the provider's SDK makes on its own; leave unset for the SDK default. The runtime passes 0 and retries itself. */
  maxRetries?: number;
}

export class BedrockBackend extends BaseLLMBackend {
  readonly provider = 'bedrock' as const;
  private config: BedrockConfig;
  private clientPromise: Promise<BedrockRuntimeClientType> | null = null;
  private readonly warnOnce = createWarnOnce();

  constructor(config: BedrockConfig) {
    super();
    this.config = config;
  }

  private async getClient(): Promise<BedrockRuntimeClientType> {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        const ctx: LLMErrorContext = { provider: this.provider };
        try {
          const moduleName = '@aws-sdk/client-bedrock-runtime';
          const { BedrockRuntimeClient } = await import(/* webpackIgnore: true */ moduleName);

          const clientConfig: Record<string, unknown> = {};
          if (this.config.region) {
            clientConfig.region = this.config.region;
          }
          if (this.config.profile) {
            clientConfig.profile = this.config.profile;
          }
          if (this.config.endpoint) {
            clientConfig.endpoint = this.config.endpoint;
          }
          if (this.config.accessKeyId && this.config.secretAccessKey) {
            clientConfig.credentials = {
              accessKeyId: this.config.accessKeyId,
              secretAccessKey: this.config.secretAccessKey,
              ...(this.config.sessionToken ? { sessionToken: this.config.sessionToken } : {}),
            };
          }

          if (this.config.maxRetries !== undefined) {
            clientConfig.maxAttempts = this.config.maxRetries + 1;
          }

          return new BedrockRuntimeClient(clientConfig);
        } catch (error) {
          this.clientPromise = null;
          const { code, message } = error as NodeJS.ErrnoException;
          throw llmConfigError(
            ctx,
            code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND'
              ? 'AWS SDK not installed. Run: pnpm add @aws-sdk/client-bedrock-runtime'
              : `Could not set up the Bedrock client: ${message}`
          );
        }
      })();
    }
    return this.clientPromise;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const ctx: LLMErrorContext = {
      provider: this.provider,
      model: request.model,
    };

    const client = await this.getClient();
    const moduleName = '@aws-sdk/client-bedrock-runtime';
    const { ConverseCommand } = await import(/* webpackIgnore: true */ moduleName);

    const { response, recorder } = await this.sendWithThinking(request, ctx, (input) => {
      const command = new ConverseCommand(input);
      return (
        request.signal
          ? client.send(command, { abortSignal: request.signal })
          : client.send(command)
      ) as Promise<ConverseCommandOutput>;
    });

    return this.parseResponse(response, recorder);
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<ChatStreamChunk> {
    const ctx: LLMErrorContext = {
      provider: this.provider,
      model: request.model,
    };

    const client = await this.getClient();
    const moduleName = '@aws-sdk/client-bedrock-runtime';
    const { ConverseStreamCommand } = await import(/* webpackIgnore: true */ moduleName);

    const { response, recorder } = await this.sendWithThinking(request, ctx, (input) => {
      const command = new ConverseStreamCommand(input satisfies ConverseStreamCommandInput);
      return (
        request.signal
          ? client.send(command, { abortSignal: request.signal })
          : client.send(command)
      ) as Promise<ConverseStreamCommandOutput>;
    });

    const id = this.generateId();
    const state: StreamState = {
      toolUses: [],
      toolCallInputs: new Map(),
      toolInputs: new ToolInputStream(),
      reasoning: new Map(),
      texts: new Map(),
      recorder,
      complete: false,
    };

    if (!response.stream) throw llmStreamCutOff(ctx);

    try {
      for await (const event of response.stream) {
        yield* this.processStreamEvent(event, id, state);
      }
    } catch (e) {
      throw this.wrapBedrockError(e, ctx, request.signal);
    }
    const aborted = abortReason(request.signal);
    if (aborted) throw aborted;
    if (!state.complete) throw llmStreamCutOff(ctx);
  }

  /**
   * Sends `request` with the thinking blocks the model still accepts, and once more without any
   * when the API refuses them all the same.
   */
  private async sendWithThinking<T>(
    request: ChatRequest,
    ctx: LLMErrorContext,
    send: (input: ConverseCommandInput) => Promise<T>
  ): Promise<{ response: T; recorder: ThinkingRecorder }> {
    const planned = await this.buildConverseInput(request, true);
    try {
      return { response: await send(planned.input), recorder: planned.thinking.recorder() };
    } catch (error) {
      if (!isThinkingReplayError(error)) throw this.wrapBedrockError(error, ctx, request.signal);
    }

    this.warnOnce(
      `thinking-replay:${request.model}`,
      'Bedrock rejected replayed thinking blocks; retrying without them',
      { provider: this.provider, model: request.model }
    );
    const bare = await this.buildConverseInput(request, false);
    try {
      return { response: await send(bare.input), recorder: bare.thinking.recorder() };
    } catch (error) {
      throw this.wrapBedrockError(error, ctx, request.signal);
    }
  }

  private *processStreamEvent(
    event: StreamEvent,
    id: string,
    state: StreamState
  ): Generator<ChatStreamChunk> {
    const { toolUses, toolCallInputs } = state;
    if (event.contentBlockStart?.start?.toolUse) {
      const idx = event.contentBlockStart.contentBlockIndex ?? 0;
      const use = event.contentBlockStart.start.toolUse;
      toolCallInputs.set(idx, { id: use.toolUseId ?? '', name: use.name ?? '', input: '' });
      const toolInput = state.toolInputs.piece(idx, {
        ...(use.toolUseId && { id: use.toolUseId }),
        ...(use.name && { name: use.name }),
      });
      if (toolInput.length > 0) yield { id, delta: { toolInput } };
    }

    if (event.contentBlockDelta) {
      const idx = event.contentBlockDelta.contentBlockIndex ?? 0;
      const delta = event.contentBlockDelta.delta;

      if (delta?.text) {
        state.texts.set(idx, (state.texts.get(idx) ?? '') + delta.text);
        yield {
          id,
          delta: { content: delta.text },
        };
      }

      if (delta?.toolUse?.input) {
        const existing = toolCallInputs.get(idx);
        if (existing) {
          existing.input += delta.toolUse.input;
          const toolInput = state.toolInputs.piece(idx, { arguments: delta.toolUse.input });
          if (toolInput.length > 0) yield { id, delta: { toolInput } };
        }
      }

      if (delta?.reasoningContent) {
        const block = state.reasoning.get(idx) ?? {};
        const { text, signature, redactedContent } = delta.reasoningContent;
        if (text) {
          block.reasoningText = {
            text: (block.reasoningText?.text ?? '') + text,
            signature: block.reasoningText?.signature,
          };
          yield { id, delta: { reasoning: text } };
        }
        if (signature) {
          block.reasoningText = { text: block.reasoningText?.text ?? '', signature };
        }
        if (redactedContent) block.redactedContent = redactedContent;
        state.reasoning.set(idx, block);
      }
    }

    if (event.contentBlockStop) {
      const idx = event.contentBlockStop.contentBlockIndex ?? 0;
      const toolCall = toolCallInputs.get(idx);
      const reasoning = state.reasoning.get(idx);
      if (reasoning) {
        const item = toThinkingItem(reasoning);
        if (item) state.recorder.thinking(item);
      } else if (toolCall) {
        const { id: callId, name, input } = toolCall;
        const call = { id: callId, name, ...toolCallArguments(input) };
        toolUses.push({ ...toolCall, replay: state.recorder.replayOf(call) });
        toolCallInputs.delete(idx);
        const toolInput = state.toolInputs.end(idx);
        if (toolInput.length > 0) yield { id, delta: { toolInput } };
      } else {
        state.recorder.text(state.texts.get(idx) ?? '');
      }
    }

    if (event.messageStop) {
      state.complete = true;
      const finishReason = mapClaudeStopReason(event.messageStop.stopReason);
      const toolCalls = finishRunsTools(finishReason)
        ? toolUses.map((use) => ({
            id: use.id,
            name: use.name,
            ...toolCallArguments(use.input),
            ...(use.replay && { replay: use.replay }),
          }))
        : [];
      const end = normalizeTurn({ finishReason, toolCalls });
      yield { id, delta: { toolCalls: end.toolCalls }, finishReason: end.finishReason };
    }

    if (event.metadata?.usage) {
      yield { id, delta: {}, usage: toChatUsage(event.metadata.usage) };
    }
  }

  private systemText(messages: Message[]): string {
    return messages
      .filter((message) => message.role === 'system')
      .map((message) => this.getTextContent(message.content))
      .filter((text) => text.length > 0)
      .join('\n\n');
  }

  private async convertMessages(
    messages: Message[],
    thinking: ThinkingReplay,
    signal?: AbortSignal
  ): Promise<BedrockMessage[]> {
    const bedrockMessages: BedrockMessage[] = [];

    for (const msg of messages) {
      switch (msg.role) {
        case 'system':
          break;

        case 'user':
          bedrockMessages.push({
            role: 'user',
            content: await this.convertContentToBlocks(msg.content, signal),
          });
          break;

        case 'assistant': {
          if (isBlankAnswer(msg)) break;
          const text = await this.convertContentToBlocks(msg.content, signal);
          const toolCalls = (msg as Message & { toolCalls?: ToolCall[] }).toolCalls ?? [];
          const calls = toolCalls.map((tc) => ({
            thinking: thinking.blocksOf(tc).map(toReasoningContent),
            toolUse: {
              toolUse: { toolUseId: tc.id, name: tc.name, input: tc.arguments as DocumentType },
            },
          }));
          const [first, ...rest] = calls;
          bedrockMessages.push({
            role: 'assistant',
            content: first
              ? [
                  ...first.thinking,
                  ...text,
                  first.toolUse,
                  ...rest.flatMap((call) => [...call.thinking, call.toolUse]),
                ]
              : text,
          });
          break;
        }

        case 'tool': {
          const toolResultBlock: ContentBlock = {
            toolResult: {
              toolUseId: msg.toolCallId ?? '',
              content:
                typeof msg.content === 'string'
                  ? [{ text: msg.content }]
                  : await this.convertContentToBlocks(msg.content, signal),
            },
          };
          const previous = bedrockMessages[bedrockMessages.length - 1];
          if (
            previous?.role === 'user' &&
            previous.content.length > 0 &&
            previous.content.every((block) => block.toolResult !== undefined)
          ) {
            previous.content.push(toolResultBlock);
          } else {
            bedrockMessages.push({ role: 'user', content: [toolResultBlock] });
          }
          break;
        }
      }
    }

    return bedrockMessages;
  }

  private async convertContentToBlocks(
    content: MessageContent,
    signal?: AbortSignal
  ): Promise<ContentBlock[]> {
    if (typeof content === 'string') {
      return content ? [{ text: content }] : [];
    }

    const blocks = await Promise.all(content.map((part) => this.convertContentPart(part, signal)));
    return blocks.filter((b): b is ContentBlock => b !== null);
  }

  private async convertContentPart(
    part: ContentPart,
    signal?: AbortSignal
  ): Promise<ContentBlock | null> {
    switch (part.type) {
      case 'text':
        return { text: part.text };
      case 'image_base64':
        return {
          image: {
            format: (part.image_base64.media_type.split('/')[1] || 'png') as
              'png' | 'jpeg' | 'gif' | 'webp',
            source: {
              bytes: Uint8Array.from(atob(part.image_base64.data), (c) => c.charCodeAt(0)),
            },
          },
        };
      case 'image_url': {
        const fetched = await fetchImageAsBase64(part.image_url.url, { signal });
        const format = (fetched.mediaType.split('/')[1] || 'png') as
          'png' | 'jpeg' | 'gif' | 'webp';
        return {
          image: {
            format,
            source: {
              bytes: Uint8Array.from(atob(fetched.data), (c) => c.charCodeAt(0)),
            },
          },
        };
      }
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

  private buildInferenceConfig(
    request: ChatRequest,
    thinking: ClaudeThinkingParams
  ): InferenceConfiguration | undefined {
    const inferenceConfig: InferenceConfiguration = {};
    const budgetThinking = thinking.thinking?.type === 'enabled';
    if (budgetThinking) inferenceConfig.maxTokens = thinking.maxTokens;
    else if (request.maxTokens !== undefined) inferenceConfig.maxTokens = request.maxTokens;

    const { temperature, topP } = budgetThinking
      ? {}
      : resolveClaudeSampling(request.model, {
          temperature: request.temperature,
          topP: request.topP,
        });
    if (temperature !== undefined) inferenceConfig.temperature = temperature;
    if (topP !== undefined) inferenceConfig.topP = topP;
    if (request.stop) inferenceConfig.stopSequences = request.stop;

    return Object.keys(inferenceConfig).length > 0 ? inferenceConfig : undefined;
  }

  private convertTool(tool: ToolSchema): BedrockTool {
    return {
      toolSpec: {
        name: tool.name,
        description: tool.description,
        inputSchema: {
          json: tool.parameters as DocumentType,
        },
      },
    };
  }

  /**
   * Map a provider-neutral tool choice to Converse `toolChoice`. Claude models that
   * reject forced tool use (Opus 5.5, Sonnet 5.5, Fable 5.1, Mythos 5.1 and later)
   * get `auto` plus a system-prompt instruction naming the required tool, and a
   * one-time warning is logged per model and choice kind. Converse has no `none`, so the
   * instruction says it.
   */
  private convertToolChoice(
    choice: ToolChoice | undefined,
    model: string
  ): { toolChoice: ToolChoiceConfig | undefined; instruction: string } {
    if (!choice) return { toolChoice: undefined, instruction: '' };
    if (choice === 'none') return { toolChoice: undefined, instruction: NO_TOOLS_INSTRUCTION };
    if (choice === 'auto') return { toolChoice: { auto: {} }, instruction: '' };

    const toolName = choice === 'required' ? undefined : choice.function.name;
    if (supportsForcedToolChoice(model)) {
      return {
        toolChoice: toolName ? { tool: { name: toolName } } : { any: {} },
        instruction: '',
      };
    }

    this.warnOnce(
      `forced-tool-choice:${model}:${toolName ? 'tool' : 'any'}`,
      `${model} does not support forced tool use; falling back to toolChoice "auto" with a system-prompt instruction`,
      { provider: this.provider, model, requested: toolName ?? 'required' }
    );
    return { toolChoice: { auto: {} }, instruction: forcedToolChoiceInstruction(toolName) };
  }

  /**
   * JSON output for Converse: `outputConfig.textFormat` where Bedrock enforces the
   * schema (Claude 4.5 – 4.6), otherwise a system-prompt instruction.
   */
  private prepareResponseFormat(request: ChatRequest): {
    outputConfig?: OutputConfiguration;
    instruction: string;
  } {
    const format = request.responseFormat;
    if (!format || format.type === 'text') return { instruction: '' };
    if (format.type === 'json_object') return { instruction: jsonOutputInstruction() };

    const { jsonSchema } = format;
    if (!supportsBedrockStructuredOutput(request.model)) {
      return { instruction: jsonOutputInstruction(jsonSchema.schema) };
    }

    return {
      instruction: '',
      outputConfig: {
        textFormat: {
          type: 'json_schema',
          structure: {
            jsonSchema: {
              schema: JSON.stringify(toClaudeStrictJsonSchema(jsonSchema.schema)),
              name: jsonSchema.name,
              ...(jsonSchema.description && { description: jsonSchema.description }),
            },
          },
        },
      },
    };
  }

  /**
   * The tools to send. A request that must not call any leaves them out, unless the conversation
   * holds tool calls: Converse refuses those without a `toolConfig`.
   */
  private toolsOf(request: ChatRequest): ToolSchema[] {
    const tools = request.tools ?? [];
    if (request.toolChoice !== 'none') return tools;
    return request.messages.some((message) => message.role === 'tool') ? tools : [];
  }

  private async buildConverseInput(
    request: ChatRequest,
    replayThinking: boolean
  ): Promise<{ input: ConverseCommandInput; thinking: ThinkingReplay }> {
    const input: ConverseCommandInput = { modelId: request.model, messages: [] };

    const tools = this.toolsOf(request);
    const hasTools = tools.length > 0;
    const { toolChoice, instruction: toolInstruction } = hasTools
      ? this.convertToolChoice(request.toolChoice, request.model)
      : { toolChoice: undefined, instruction: '' };

    if (hasTools) {
      input.toolConfig = {
        tools: tools.map((t) => this.convertTool(t)),
        ...(toolChoice && { toolChoice }),
      };
    }

    const { outputConfig, instruction: formatInstruction } = this.prepareResponseFormat(request);
    if (outputConfig) {
      input.outputConfig = outputConfig;
    }

    const systemText = [this.systemText(request.messages), toolInstruction, formatInstruction]
      .filter((part) => part.length > 0)
      .join('\n\n');
    if (systemText) {
      input.system = [{ text: systemText }];
    }

    const replayed = planThinkingReplay({
      model: request.model,
      system: systemText,
      tools: input.toolConfig?.tools ?? [],
      messages: request.messages,
      replay: replayThinking,
    });
    if (replayed.leftOut > 0) {
      getLogger().debug('Left out thinking from before the conversation changed', {
        provider: this.provider,
        model: request.model,
        blocks: replayed.leftOut,
      });
    }
    input.messages = await this.convertMessages(request.messages, replayed, request.signal);

    const forcedTool = toolChoice?.any !== undefined || toolChoice?.tool !== undefined;
    const reasoning = claudeThinkingParams(
      request.model,
      request.reasoning,
      request.maxTokens ?? 4096
    );
    const thinking =
      reasoning.budgetThinking && forcedTool ? { ...reasoning, thinking: undefined } : reasoning;
    const additional = {
      ...(thinking.thinking && { thinking: thinking.thinking }),
      ...(thinking.effort && { output_config: { effort: thinking.effort } }),
    };
    if (Object.keys(additional).length > 0) {
      input.additionalModelRequestFields = additional;
    }

    const inferenceConfig = this.buildInferenceConfig(request, thinking);
    if (inferenceConfig) {
      input.inferenceConfig = inferenceConfig;
    }

    if (request.cache && takesCachePoints(request.model)) {
      input.system = [...(input.system ?? []), { cachePoint: { type: 'default' } }];
      const last = input.messages.at(-1);
      if (last) last.content = [...last.content, { cachePoint: { type: 'default' } }];
    }

    return { input, thinking: replayed };
  }

  private parseResponse(response: ConverseCommandOutput, recorder: ThinkingRecorder): ChatResponse {
    const message = response.output?.message;
    let content = '';
    let reasoning = '';
    const toolCalls: ToolCall[] = [];

    if (message?.content) {
      for (const block of message.content) {
        if ('text' in block && block.text) {
          content += block.text;
          recorder.text(block.text);
        } else if (block.reasoningContent) {
          reasoning += block.reasoningContent.reasoningText?.text ?? '';
          const item = toThinkingItem(block.reasoningContent);
          if (item) recorder.thinking(item);
        } else if ('toolUse' in block && block.toolUse) {
          const call: ToolCall = {
            id: block.toolUse.toolUseId ?? '',
            name: block.toolUse.name ?? '',
            arguments: (block.toolUse.input as Record<string, unknown>) ?? {},
          };
          const replay = recorder.replayOf(call);
          toolCalls.push({ ...call, ...(replay && { replay }) });
        }
      }
    }

    return normalizeTurn({
      id: this.generateId(),
      content,
      toolCalls,
      finishReason: mapClaudeStopReason(response.stopReason),
      usage: toChatUsage(response.usage ?? {}),
      ...(reasoning && { reasoning }),
    });
  }

  /**
   * An AWS SDK error as an `LLMError`, classified by the exception's name, then by its HTTP
   * status, and only for errors with neither by whole words of its message. A call the caller
   * aborted fails with the abort reason instead.
   */
  private wrapBedrockError(error: unknown, ctx: LLMErrorContext, signal?: AbortSignal): never {
    const aborted = abortReason(signal);
    if (aborted) throw aborted;
    if (error instanceof LLMError) throw error;
    if (!(error instanceof Error)) throw llmUnavailable(ctx, String(error));

    const known = BEDROCK_EXCEPTIONS[error.name];
    const status =
      known?.status ??
      (error as AWSServiceError).$metadata?.httpStatusCode ??
      statusFromMessage(error.message);
    if (status !== undefined) {
      throw createLLMError({ ...ctx, statusCode: status }, status, error.message, {
        cause: error,
        retryAfterOverride: retryAfterOf(error as AWSServiceError),
        ...(known?.kind && { kind: known.kind }),
      });
    }
    throw llmUnavailable(ctx, error.message, error);
  }
}

/**
 * What each Bedrock Runtime exception means, with the HTTP status the API sends it with, from
 * the Bedrock Runtime API reference. Exceptions of a stream that already began (`ConverseStream`
 * events such as `throttlingException`) reach the SDK's caller under the same names. A
 * `ValidationException` is read from its message, which tells a context overflow apart.
 */
const BEDROCK_EXCEPTIONS: Record<string, { status: number; kind?: LLMErrorKind }> = {
  ValidationException: { status: 400 },
  ServiceQuotaExceededException: { status: 400, kind: 'quota' },
  UnrecognizedClientException: { status: 401, kind: 'authentication' },
  ExpiredTokenException: { status: 401, kind: 'authentication' },
  AccessDeniedException: { status: 403, kind: 'permission' },
  ResourceNotFoundException: { status: 404, kind: 'not_found' },
  ModelTimeoutException: { status: 408, kind: 'timeout' },
  ModelErrorException: { status: 424, kind: 'server_error' },
  ModelStreamErrorException: { status: 424, kind: 'server_error' },
  ThrottlingException: { status: 429, kind: 'rate_limit' },
  ModelNotReadyException: { status: 429, kind: 'overloaded' },
  InternalServerException: { status: 500, kind: 'server_error' },
  ServiceUnavailableException: { status: 503, kind: 'overloaded' },
};

interface AWSServiceError extends Error {
  $metadata?: { httpStatusCode?: number };
  $response?: { headers?: Record<string, string | undefined> };
}

/** The wait the response of a failed AWS call asks for, in milliseconds, from its `retry-after` header. */
function retryAfterOf(error: AWSServiceError): number | undefined {
  const headers = error.$response?.headers;
  if (!headers) return undefined;
  const value = Object.entries(headers).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
  return value === undefined
    ? undefined
    : retryAfterFromHeaders(new Headers({ 'retry-after': value }));
}

/** A status for an error that carries neither an exception name nor an HTTP status. */
function statusFromMessage(message: string): number | undefined {
  const lower = message.toLowerCase();
  if (/\bthrottl|\brate limit|\btoo many requests\b/.test(lower)) return 429;
  if (/\baccess denied\b|\bnot authorized\b|\bunauthorized\b|\bsecurity token\b/.test(lower)) {
    return 403;
  }
  return undefined;
}

interface StreamState {
  /** Finished `toolUse` blocks, kept as raw JSON until the turn's stop reason is known */
  toolUses: Array<{ id: string; name: string; input: string; replay?: ToolCallReplayState }>;
  toolCallInputs: Map<number, { id: string; name: string; input: string }>;
  /** What the client hears of the calls while the model writes them */
  toolInputs: ToolInputStream;
  reasoning: Map<number, ReasoningContentBlock>;
  texts: Map<number, string>;
  recorder: ThinkingRecorder;
  /** Whether the message ended, so the stream was not cut off */
  complete: boolean;
}

/**
 * Bedrock reports uncached input apart from cache reads and writes, like the
 * Anthropic API; the total input is their sum.
 */
function toChatUsage(usage: BedrockUsage): ChatUsage {
  const cacheRead = usage.cacheReadInputTokens ?? 0;
  const cacheWrite = usage.cacheWriteInputTokens ?? 0;
  const inputTokens = (usage.inputTokens ?? 0) + cacheRead + cacheWrite;
  const outputTokens = usage.outputTokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(cacheRead > 0 && { cachedInputTokens: cacheRead }),
    ...(cacheWrite > 0 && { cacheWriteTokens: cacheWrite }),
  };
}

/** A Bedrock reasoning block in the format Claude thinking blocks are kept in. */
function toThinkingItem(block: ReasoningContentBlock): Record<string, unknown> | undefined {
  if (block.redactedContent) {
    return {
      type: 'redacted_thinking',
      data: Buffer.from(block.redactedContent).toString('base64'),
    };
  }
  if (block.reasoningText?.signature) {
    return {
      type: 'thinking',
      thinking: block.reasoningText.text,
      signature: block.reasoningText.signature,
    };
  }
  return undefined;
}

function toReasoningContent(block: ClaudeThinkingBlock): ContentBlock {
  return block.type === 'thinking'
    ? { reasoningContent: { reasoningText: { text: block.thinking, signature: block.signature } } }
    : { reasoningContent: { redactedContent: Buffer.from(block.data, 'base64') } };
}
