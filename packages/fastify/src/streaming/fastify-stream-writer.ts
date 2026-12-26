import type { FastifyReply } from 'fastify';
import type { OutgoingHttpHeaders } from 'http';
import {
  encodeHeartbeat,
  resolveSseHeartbeatMs,
  startHeartbeat,
} from '@cogitator-ai/server-shared';
import { encodeSSE, encodeDone } from './helpers.js';
import {
  createStartEvent,
  createTextStartEvent,
  createTextDeltaEvent,
  createTextEndEvent,
  createReasoningStartEvent,
  createReasoningDeltaEvent,
  createReasoningEndEvent,
  createToolCallStartEvent,
  createToolCallDeltaEvent,
  createToolCallEndEvent,
  createToolResultEvent,
  createApprovalRequiredEvent,
  createInterruptRequiredEvent,
  createErrorEvent,
  createFinishEvent,
  createWorkflowEvent,
  createSwarmEvent,
  type PendingApproval,
  type PendingInterrupt,
  type StreamEvent,
  type Usage,
} from './protocol.js';

export interface FastifyStreamWriterOptions {
  /**
   * How often an SSE comment is written while the stream is open, in milliseconds,
   * so proxies and load balancers do not close a stream that waits on a slow tool or
   * model. Default: 5000. `0` turns it off.
   */
  heartbeatMs?: number;
}

export class FastifyStreamWriter {
  private reply: FastifyReply;
  private closed = false;
  private started = false;
  private readonly heartbeatMs: number;
  private stopHeartbeat: () => void = () => {};

  constructor(reply: FastifyReply, options: FastifyStreamWriterOptions = {}) {
    this.reply = reply;
    this.heartbeatMs = resolveSseHeartbeatMs(options.heartbeatMs);
  }

  private heartbeat(): boolean {
    if (!this.writable) return false;
    this.reply.raw.write(encodeHeartbeat());
    return true;
  }

  private get writable(): boolean {
    if (this.closed) return false;
    const raw = this.reply.raw;
    if (raw.writableEnded || raw.destroyed) {
      this.closed = true;
      return false;
    }
    return true;
  }

  private write(data: unknown, id?: string): void {
    if (!this.writable) return;
    this.reply.raw.write(encodeSSE(data, id));
  }

  private setupHeaders(): void {
    this.started = true;
    if (this.reply.raw.headersSent) return;
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(this.reply.getHeaders())) {
      if (value !== undefined) headers[name] = value;
    }
    this.reply.hijack();
    this.reply.raw.writeHead(200, {
      ...headers,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    this.stopHeartbeat = startHeartbeat(() => this.heartbeat(), this.heartbeatMs);
  }

  /** Opens the stream now, for one that may have no event to send */
  open(): void {
    if (this.writable && !this.started) this.setupHeaders();
  }

  /**
   * Sends one protocol event, with its `id` on a resumable stream, opening the stream first
   * when nothing was sent yet. `finish`, the last one, is followed by `data: [DONE]`
   */
  send(event: StreamEvent, id?: string): void {
    if (!this.writable) return;
    if (!this.started) this.setupHeaders();
    this.write(event, id);
    if (event.type === 'finish') this.reply.raw.write(encodeDone());
  }

  /**
   * Sends one SSE frame of `data` as JSON outside the stream protocol, such as an AG-UI event,
   * opening the stream first when nothing was sent yet
   */
  sendData(data: unknown): void {
    if (!this.writable) return;
    if (!this.started) this.setupHeaders();
    this.write(data);
  }

  start(messageId: string, threadId?: string): void {
    this.send(createStartEvent(messageId, threadId));
  }

  textStart(id: string): void {
    this.write(createTextStartEvent(id));
  }

  textDelta(id: string, delta: string): void {
    if (!delta) return;
    this.write(createTextDeltaEvent(id, delta));
  }

  textEnd(id: string): void {
    this.write(createTextEndEvent(id));
  }

  reasoningStart(id: string): void {
    this.write(createReasoningStartEvent(id));
  }

  reasoningDelta(id: string, delta: string): void {
    if (!delta) return;
    this.write(createReasoningDeltaEvent(id, delta));
  }

  reasoningEnd(id: string): void {
    this.write(createReasoningEndEvent(id));
  }

  toolCallStart(id: string, toolName: string): void {
    this.write(createToolCallStartEvent(id, toolName));
  }

  toolCallDelta(id: string, argsTextDelta: string): void {
    if (!argsTextDelta) return;
    this.write(createToolCallDeltaEvent(id, argsTextDelta));
  }

  toolCallEnd(id: string): void {
    this.write(createToolCallEndEvent(id));
  }

  toolResult(id: string, toolCallId: string, result: unknown): void {
    this.write(createToolResultEvent(id, toolCallId, result));
  }

  approvalRequired(threadId: string, approvals: readonly PendingApproval[]): void {
    this.write(createApprovalRequiredEvent(threadId, approvals));
  }

  interruptRequired(threadId: string, interrupts: readonly PendingInterrupt[]): void {
    this.write(createInterruptRequiredEvent(threadId, interrupts));
  }

  workflowEvent(event: string, data: unknown): void {
    this.write(createWorkflowEvent(event, data));
  }

  swarmEvent(event: string, data: unknown): void {
    this.write(createSwarmEvent(event, data));
  }

  error(message: string, code?: string): void {
    this.write(createErrorEvent(message, code));
  }

  finish(messageId: string, usage?: Usage): void {
    this.send(createFinishEvent(messageId, usage));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopHeartbeat();
    if (!this.started || this.reply.raw.writableEnded) return;
    this.reply.raw.once('finish', () => this.releaseConnection());
    try {
      this.reply.raw.end();
    } catch {}
  }

  /**
   * Closes the connection of a stream that ended while the server closes. Its headers promised
   * to keep it, and a server that closes drops only the connections that were idle at that
   * moment, so `close()` would wait until the keep-alive timeout of this one
   */
  private releaseConnection(): void {
    const { server } = this.reply.server;
    if (!server.listening) server.closeIdleConnections?.();
  }

  get isClosed(): boolean {
    return this.closed;
  }
}
