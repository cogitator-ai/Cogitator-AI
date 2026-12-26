import { STATUS_CODES, type IncomingMessage, type Server as HttpServer } from 'http';
import type { Duplex } from 'stream';
import type {
  AuthContext,
  RouteContext,
  WebSocketAuthFunction,
  WebSocketConfig,
  WebSocketResponse,
  WebSocketResumePayload,
  WebSocketRunPayload,
} from '../types.js';
import type { RunOptions, ToolCall, ToolResult } from '@cogitator-ai/types';
import {
  admitCaller,
  authorizeThreadAccess,
  checkRunLimits,
  isJsonObject,
  parseResumeRequest,
  parseRunRequest,
  runRequestRunOptions,
  swarmTimeoutWithin,
  toAgentRunResponse,
  toAgentToolCall,
  withSwarm,
  workflowOptionsWithin,
  type ContextPolicy,
} from '@cogitator-ai/server-shared';
import { getOwn } from '../utils/lookup.js';
import { describeError, isModuleNotFoundError } from '../utils/errors.js';
import { toSwarmRunResponse, toWorkflowRunResponse } from '../utils/results.js';

type WebSocketType = import('ws').WebSocket;
type WebSocketServerType = import('ws').WebSocketServer;
type RawData = import('ws').RawData;

interface ClientState {
  auth?: AuthContext;
  /** Builds the `deps` of each agent run on the connection, from its upgrade request */
  deps?: () => unknown | Promise<unknown>;
  abortController?: AbortController;
}

type AuthorizeOutcome = { ok: true; auth: AuthContext | undefined } | { ok: false; status: number };

type ParsedMessage =
  | { type: 'ping'; id?: string }
  | { type: 'stop'; id?: string }
  | { type: 'run'; id?: string; payload: unknown }
  | { type: 'resume'; id?: string; payload: unknown };

const WS_OPEN = 1;
const DEFAULT_PATH = '/ws';
const DEFAULT_PING_INTERVAL = 30_000;
const DEFAULT_MAX_PAYLOAD = 1024 * 1024;
/** How long a client may take to leave a server that closes, before it is cut off */
const CLIENT_GOODBYE_MS = 1000;
const RUN_TYPES: readonly WebSocketRunPayload['type'][] = ['agent', 'workflow', 'swarm'];

type EmitEvent = (event: Record<string, unknown>) => void;

function isRunType(value: unknown): value is WebSocketRunPayload['type'] {
  return RUN_TYPES.some((runType) => runType === value);
}

class ClientFacingError extends Error {}

/**
 * Serves WebSocket runs on `server`, with the agents, workflows, swarms, `limits` and
 * `authorizeThread` of `ctx`, and its `anonymous` policy when `config` sets none.
 *
 * @throws Error when `ctx.limits` holds a limit that is not a positive integer
 */
export async function setupWebSocket(
  server: HttpServer,
  ctx: RouteContext,
  config: WebSocketConfig = {}
): Promise<WebSocketServerType | null> {
  checkRunLimits(ctx.limits);
  let wsModule: typeof import('ws');
  try {
    wsModule = await import('ws');
  } catch (error) {
    if (!isModuleNotFoundError(error)) throw error;
    console.warn('[CogitatorKoa] WebSocket setup skipped: the "ws" package is not installed');
    return null;
  }

  const path = config.path ?? DEFAULT_PATH;
  const pingInterval = config.pingInterval ?? DEFAULT_PING_INTERVAL;
  const pingTimeout = config.pingTimeout ?? pingInterval;
  const anonymous = config.anonymous ?? ctx.anonymous;
  /** `close()` of `ws` waits for its clients without telling them, so this one sends them away */
  class CogitatorWebSocketServer extends wsModule.WebSocketServer {
    override close(callback?: (error?: Error) => void): void {
      super.close(callback);
      for (const client of this.clients) client.close(1001, 'Server is shutting down');
      const cutOff = setTimeout(() => {
        for (const client of this.clients) client.terminate();
      }, CLIENT_GOODBYE_MS);
      this.once('close', () => clearTimeout(cutOff));
    }
  }

  const wss = new CogitatorWebSocketServer({
    noServer: true,
    maxPayload: config.maxPayloadSize ?? DEFAULT_MAX_PAYLOAD,
  });
  const authResults = new WeakMap<IncomingMessage, AuthContext | undefined>();

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (getPathname(req) !== path) {
      if (server.listenerCount('upgrade') === 1) rejectUpgrade(socket, 404);
      return;
    }

    const onSocketError = () => socket.destroy();
    socket.on('error', onSocketError);

    void authorize(config.auth, anonymous, req).then((outcome) => {
      if (!outcome.ok) {
        rejectUpgrade(socket, outcome.status);
        return;
      }
      if (socket.destroyed) return;
      socket.off('error', onSocketError);
      authResults.set(req, outcome.auth);
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });
  };

  server.on('upgrade', onUpgrade);
  wss.on('close', () => {
    server.off('upgrade', onUpgrade);
  });

  wss.on('connection', (ws: WebSocketType, req: IncomingMessage) => {
    const deps = config.deps;
    const connection = { auth: authResults.get(req), ...(deps && { deps: () => deps(req) }) };
    handleConnection(ws, ctx, connection, pingInterval, pingTimeout);
  });

  return wss;
}

function getPathname(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '';
  }
}

async function authorize(
  auth: WebSocketAuthFunction | undefined,
  anonymous: WebSocketConfig['anonymous'],
  req: IncomingMessage
): Promise<AuthorizeOutcome> {
  try {
    const caller = auth ? await auth(req) : undefined;
    const refusal = admitCaller(caller?.userId, anonymous);
    return refusal ? { ok: false, status: refusal.status } : { ok: true, auth: caller };
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    if (status !== undefined && status >= 500) {
      console.error('[CogitatorKoa] WebSocket auth error:', error);
      return { ok: false, status: 500 };
    }
    return { ok: false, status: 401 };
  }
}

function rejectUpgrade(socket: Duplex, status: number): void {
  if (socket.writable) {
    const message = STATUS_CODES[status] ?? 'Error';
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\n` +
        'Connection: close\r\n' +
        'Content-Type: text/plain\r\n' +
        `Content-Length: ${Buffer.byteLength(message)}\r\n` +
        `\r\n${message}`
    );
  }
  socket.destroy();
}

function handleConnection(
  ws: WebSocketType,
  ctx: RouteContext,
  connection: Pick<ClientState, 'auth' | 'deps'>,
  pingInterval: number,
  pingTimeout: number
): void {
  const { auth, deps } = connection;
  const state: ClientState = { ...(auth && { auth }), ...(deps && { deps }) };
  let pongTimer: NodeJS.Timeout | undefined;

  const heartbeat = setInterval(() => {
    if (pongTimer) return;
    ws.ping();
    pongTimer = setTimeout(() => ws.terminate(), pingTimeout);
  }, pingInterval);

  const cleanup = () => {
    clearInterval(heartbeat);
    clearTimeout(pongTimer);
    pongTimer = undefined;
    state.abortController?.abort();
  };

  ws.on('pong', () => {
    clearTimeout(pongTimer);
    pongTimer = undefined;
  });

  ws.on('message', (data: RawData) => {
    void handleRawMessage(ws, data, ctx, state);
  });

  ws.on('close', cleanup);
  ws.on('error', cleanup);
}

async function handleRawMessage(
  ws: WebSocketType,
  data: RawData,
  ctx: RouteContext,
  state: ClientState
): Promise<void> {
  const message = parseMessage(data);
  if (!message.ok) {
    sendResponse(ws, { type: 'error', error: message.error });
    return;
  }

  switch (message.value.type) {
    case 'ping':
      sendResponse(ws, { type: 'pong', id: message.value.id });
      return;
    case 'stop':
      state.abortController?.abort();
      return;
    case 'run':
      await handleRun(ws, message.value.id, message.value.payload, ctx, state);
      return;
    case 'resume':
      await handleResume(ws, message.value.id, message.value.payload, ctx, state);
      return;
  }
}

function parseMessage(
  data: RawData
): { ok: true; value: ParsedMessage } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(rawDataToString(data));
  } catch {
    return { ok: false, error: 'Invalid JSON message' };
  }

  if (!isJsonObject(raw)) return { ok: false, error: 'Message must be a JSON object' };
  if (raw.id !== undefined && typeof raw.id !== 'string') {
    return { ok: false, error: 'Message "id" must be a string' };
  }

  const id = raw.id;
  switch (raw.type) {
    case 'ping':
    case 'stop':
      return { ok: true, value: { type: raw.type, id } };
    case 'run':
    case 'resume':
      return { ok: true, value: { type: raw.type, id, payload: raw.payload } };
    default:
      return { ok: false, error: `Unsupported message type: ${String(raw.type)}` };
  }
}

function rawDataToString(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

function parseRunPayload(
  payload: unknown,
  acceptContext: ContextPolicy
): WebSocketRunPayload | string {
  if (!isJsonObject(payload)) return 'Invalid run payload';
  const { type, name } = payload;

  if (!isRunType(type)) {
    return `Unsupported run type: ${String(type)}`;
  }
  if (typeof name !== 'string' || !name) return 'Invalid run payload: "name" is required';
  const parsed = parseRunRequest(payload, { acceptContext });
  if (!parsed.ok) return `Invalid run payload: ${parsed.message}`;
  return { type, name, ...parsed.value };
}

function parseResumePayload(payload: unknown): WebSocketResumePayload | string {
  if (!isJsonObject(payload)) return 'Invalid resume payload';
  const { name } = payload;
  if (typeof name !== 'string' || !name) return 'Invalid resume payload: "name" is required';
  const parsed = parseResumeRequest(payload);
  if (!parsed.ok) return `Invalid resume payload: ${parsed.message}`;
  return { name, ...parsed.value };
}

async function handleRun(
  ws: WebSocketType,
  id: string | undefined,
  rawPayload: unknown,
  ctx: RouteContext,
  state: ClientState
): Promise<void> {
  const payload = parseRunPayload(rawPayload, ctx.acceptContext ?? false);
  if (typeof payload === 'string') {
    sendResponse(ws, { type: 'error', id, error: payload });
    return;
  }

  await runOverSocket(ws, id, state, 'WebSocket run error', async (signal, emit) => {
    await authorizeThread(ctx, state, payload.threadId);
    return executeRun(payload, ctx, state, signal, emit);
  });
}

async function handleResume(
  ws: WebSocketType,
  id: string | undefined,
  rawPayload: unknown,
  ctx: RouteContext,
  state: ClientState
): Promise<void> {
  const payload = parseResumePayload(rawPayload);
  if (typeof payload === 'string') {
    sendResponse(ws, { type: 'error', id, error: payload });
    return;
  }

  await runOverSocket(ws, id, state, 'WebSocket resume error', async (signal, emit) => {
    await authorizeThread(ctx, state, payload.threadId);
    return executeResume(payload, ctx, state, signal, emit);
  });
}

async function runOverSocket(
  ws: WebSocketType,
  id: string | undefined,
  state: ClientState,
  label: string,
  execute: (signal: AbortSignal, emit: EmitEvent) => Promise<unknown>
): Promise<void> {
  if (state.abortController) {
    sendResponse(ws, { type: 'error', id, error: 'A run is already in progress' });
    return;
  }

  const abortController = new AbortController();
  state.abortController = abortController;
  const emit: EmitEvent = (event) => {
    sendResponse(ws, { type: 'event', id, payload: event });
  };

  try {
    const result = await execute(abortController.signal, emit);
    if (abortController.signal.aborted) {
      emit({ type: 'cancelled' });
    } else {
      emit({ type: 'complete', result });
    }
  } catch (error) {
    if (abortController.signal.aborted) {
      emit({ type: 'cancelled' });
    } else if (error instanceof ClientFacingError) {
      sendResponse(ws, { type: 'error', id, error: error.message });
    } else {
      sendResponse(ws, { type: 'error', id, error: describeError(error, label).message });
    }
  } finally {
    if (state.abortController === abortController) {
      state.abortController = undefined;
    }
  }
}

/** Refuses a run on a thread the `authorizeThread` of `ctx` keeps the connection's caller from */
async function authorizeThread(
  ctx: RouteContext,
  state: ClientState,
  threadId: string | undefined
): Promise<void> {
  const refusal = await authorizeThreadAccess(ctx.authorizeThread, state.auth, threadId);
  if (refusal) throw new ClientFacingError(refusal.message);
}

/** The `deps` an agent run on the connection gets, none without `WebSocketConfig.deps` */
async function runDeps(state: ClientState): Promise<{ deps?: unknown }> {
  return state.deps ? { deps: await state.deps() } : {};
}

function agentStreamCallbacks(
  emit: EmitEvent
): Pick<RunOptions, 'onToken' | 'onReasoning' | 'onToolCall' | 'onToolResult'> {
  return {
    onToken: (token: string) => emit({ type: 'token', delta: token }),
    onReasoning: (delta: string) => emit({ type: 'reasoning', delta }),
    onToolCall: (toolCall: ToolCall) => emit({ type: 'tool-call', ...toAgentToolCall(toolCall) }),
    onToolResult: (toolResult: ToolResult) => emit({ type: 'tool-result', ...toolResult }),
  };
}

async function executeResume(
  payload: WebSocketResumePayload,
  ctx: RouteContext,
  state: ClientState,
  signal: AbortSignal,
  emit: EmitEvent
): Promise<unknown> {
  const agent = getOwn(ctx.agents, payload.name);
  if (!agent) throw new ClientFacingError(`Agent '${payload.name}' not found`);

  const result = await ctx.runtime.resume(agent, payload.threadId, {
    userId: state.auth?.userId,
    ...(await runDeps(state)),
    decisions: payload.decisions,
    defaultDecision: payload.defaultDecision,
    responses: payload.responses,
    stream: true,
    signal,
    ...agentStreamCallbacks(emit),
  });
  return toAgentRunResponse(result);
}

async function executeRun(
  payload: WebSocketRunPayload,
  ctx: RouteContext,
  state: ClientState,
  signal: AbortSignal,
  emit: EmitEvent
): Promise<unknown> {
  const userId = state.auth?.userId;
  switch (payload.type) {
    case 'agent': {
      const agent = getOwn(ctx.agents, payload.name);
      if (!agent) throw new ClientFacingError(`Agent '${payload.name}' not found`);

      const result = await ctx.runtime.run(agent, {
        input: payload.input,
        context: payload.context,
        threadId: payload.threadId,
        ...runRequestRunOptions(payload),
        userId,
        ...(await runDeps(state)),
        stream: true,
        signal,
        ...agentStreamCallbacks(emit),
      });
      return toAgentRunResponse(result);
    }

    case 'workflow': {
      const workflow = getOwn(ctx.workflows, payload.name);
      if (!workflow) throw new ClientFacingError(`Workflow '${payload.name}' not found`);

      const { WorkflowExecutor } = await importOptional(
        () => import('@cogitator-ai/workflows'),
        'Workflows'
      );
      const executor = new WorkflowExecutor(ctx.runtime);
      const result = await executor.execute(
        workflow,
        { input: payload.input },
        { ...workflowOptionsWithin({}, ctx.limits), signal }
      );
      if (result.error) throw result.error;
      return toWorkflowRunResponse(result);
    }

    case 'swarm': {
      const swarmConfig = getOwn(ctx.swarms, payload.name);
      if (!swarmConfig) throw new ClientFacingError(`Swarm '${payload.name}' not found`);

      const { Swarm } = await importOptional(() => import('@cogitator-ai/swarms'), 'Swarms');
      return withSwarm(new Swarm(ctx.runtime, swarmConfig), async (swarm) => {
        const onAbort = () => swarm.abort();
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          const result = await swarm.run({
            input: payload.input,
            context: payload.context,
            threadId: payload.threadId,
            timeout: swarmTimeoutWithin(undefined, ctx.limits),
            userId,
          });
          return toSwarmRunResponse(swarm, result);
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      });
    }
  }
}

async function importOptional<T>(load: () => Promise<T>, label: string): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (isModuleNotFoundError(error)) {
      throw new ClientFacingError(`${label} package not installed`);
    }
    throw error;
  }
}

function sendResponse(ws: WebSocketType, response: WebSocketResponse): void {
  if (ws.readyState !== WS_OPEN) return;
  try {
    ws.send(JSON.stringify(response));
  } catch (error) {
    console.error('[CogitatorKoa] WebSocket send error:', error);
  }
}
