/**
 * Message types for LLM conversations
 */

import type { ToolPresentation } from './tool';

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export type MessageContent = string | ContentPart[];

export type ContentPart = TextContentPart | ImageUrlContentPart | ImageBase64ContentPart;

export interface TextContentPart {
  type: 'text';
  text: string;
}

export interface ImageUrlContentPart {
  type: 'image_url';
  image_url: {
    url: string;
    detail?: 'auto' | 'low' | 'high';
  };
}

export interface ImageBase64ContentPart {
  type: 'image_base64';
  image_base64: {
    data: string;
    media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
    /** How closely a model of OpenAI looks at it, other providers ignore it */
    detail?: 'auto' | 'low' | 'high';
  };
}

export interface Message {
  role: MessageRole;
  content: MessageContent;
  name?: string;
  toolCallId?: string;
  /**
   * The message ends a part of the prompt that the next turns send again unchanged, such as the
   * history a context was built from: a backend that caches prompts marks the cache there.
   */
  cacheBreakpoint?: boolean;
  /**
   * Set on the `tool` message of a call that went on in the background (`Tool.background`): its
   * content only says so, and the result comes later in a message with {@link lateResult}
   */
  running?: true;
  /**
   * Set on the `user` message that brings the result of a background call. Its content is a notice
   * every model can read, a backend whose API has late tool results sends it as one instead
   */
  lateResult?: LateToolResult;
}

/** The background call whose result a message brings, see {@link Message.lateResult} */
export interface LateToolResult {
  callId: string;
  /** The tool that was called */
  name: string;
  /** The call failed or was stopped, its content says why */
  failed?: true;
}

export interface ToolCallMessage extends Message {
  role: 'assistant';
  content: string;
  toolCalls: ToolCall[];
}

export interface ToolResultMessage extends Message {
  role: 'tool';
  content: string;
  toolCallId: string;
  name: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /**
   * Opaque reasoning signature attached by the provider to this call.
   * Must be sent back unchanged with the call in follow-up requests (Gemini thought signatures).
   */
  thoughtSignature?: string;
  /**
   * Opaque provider state needed to replay this call unchanged in follow-up requests
   * (OpenAI Responses reasoning items). JSON-serializable so it survives memory persistence;
   * backends that did not produce it ignore it.
   */
  replay?: ToolCallReplayState;
  /**
   * Why the arguments the model sent for this call could not be read, such as JSON the provider
   * broke. The call keeps empty `arguments`, never runs or asks for approval, and the model gets
   * this reason as the call's error so it can call again.
   */
  argumentsError?: string;
}

/**
 * Provider output that has to travel with a tool call so stateless reasoning models can
 * continue their chain of thought on the next turn.
 */
export interface ToolCallReplayState {
  /** Provider id of the output item that carried the call (e.g. OpenAI Responses `fc_...`). */
  itemId?: string;
  /**
   * Output items the provider emitted right before the call, in order — e.g. OpenAI Responses
   * `reasoning` items with `encrypted_content` and preamble `message` items. They are sent back
   * verbatim immediately ahead of the call.
   */
  precedingItems?: Record<string, unknown>[];
  /**
   * Hash of the conversation the model read before it wrote the last of `precedingItems`, kept
   * for Claude models that reject thinking once anything before it has changed. A backend leaves
   * the thinking out of a request it no longer matches.
   */
  prefix?: string;
  /**
   * Provider metadata of the call itself (an AI SDK tool call's `providerMetadata`), sent back
   * unchanged as the call's provider options.
   */
  providerMetadata?: Record<string, unknown>;
}

export interface ToolResult {
  callId: string;
  name: string;
  /** What the tool returned, the part the model reads (`content` of a `toolOutput()` result) */
  result: unknown;
  error?: string;
  /** Why the call failed, when a code says it: `TOOL_TIMEOUT` for a call that ran out of time */
  errorCode?: string;
  /** Data the tool gave the application only (`toolOutput({ details })`), never sent to the model */
  details?: unknown;
  /** How a client shows the call, see `ToolPresentation` */
  presentation?: ToolPresentation;
  /**
   * The call went on in the background (`Tool.background`), so this is no result yet. Middleware
   * sees it in the batch of the step (`afterToolBatch`), `onToolResult` hears of the real one only
   */
  running?: true;
}
