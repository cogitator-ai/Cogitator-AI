import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  type McpHttpHandler,
  type McpServer,
} from '@modelcontextprotocol/server';
import type { McpServer as LegacyMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export interface Listening {
  url: string;
  close: () => Promise<void>;
}

/** An HTTP server in this process, on a free port of the loopback interface */
export async function listen(listener: RequestListener): Promise<Listening> {
  const http = createServer(listener);
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  };
}

export interface ModernServer extends Listening {
  handler: McpHttpHandler;
  /** The JSON-RPC methods clients named in `Mcp-Method`, in order */
  methods: string[];
}

/**
 * A server of protocol 2026-07-28, answering older clients too unless `legacy` is `reject`.
 * `before` sees each request first, and may drop its connection
 */
export async function serveModern(
  build: () => McpServer,
  options: { legacy?: 'stateless' | 'reject'; before?: (req: IncomingMessage) => void } = {}
): Promise<ModernServer> {
  const handler = createMcpHandler(build, { legacy: options.legacy ?? 'stateless' });
  const serve = toNodeHandler(handler);
  const methods: string[] = [];
  const listening = await listen((req, res) => {
    const method = req.headers['mcp-method'];
    if (typeof method === 'string') methods.push(method);
    options.before?.(req);
    if (!req.destroyed) void serve(req, res);
  });
  return {
    ...listening,
    handler,
    methods,
    close: async () => {
      await handler.close();
      await listening.close();
    },
  };
}

export interface LegacyServer extends Listening {
  /** The server of each session, in the order the sessions began */
  servers: LegacyMcpServer[];
  /** Resolves once clients opened `count` event streams, which carry what the server sends on its own */
  streaming: (count: number) => Promise<void>;
  /** Resolves once every client closed its event stream */
  left: () => Promise<void>;
}

/** A server of protocol 2025-11-25 that keeps a session per client, as most deployed ones do */
export async function serveLegacy(build: () => LegacyMcpServer): Promise<LegacyServer> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const servers: LegacyMcpServer[] = [];
  const streams: ServerResponse[] = [];
  const handle = async (...[req, res]: Parameters<RequestListener>): Promise<void> => {
    if (req.method === 'GET') streams.push(res);
    const id = req.headers['mcp-session-id'];
    let transport = typeof id === 'string' ? sessions.get(id) : undefined;
    if (!transport) {
      const opened = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (session) => void sessions.set(session, opened),
      });
      const server = build();
      servers.push(server);
      await server.connect(opened);
      transport = opened;
    }
    await transport.handleRequest(req, res);
  };
  const listening = await listen((req, res) => void handle(req, res));
  const streaming = (count: number): Promise<void> =>
    vi.waitFor(() => {
      const open = streams.filter((stream) => stream.headersSent).length;
      if (open < count) throw new Error(`${open} event streams open instead of ${count}`);
    });
  const left = (): Promise<void> =>
    vi.waitFor(() => {
      const open = streams.filter((stream) => !stream.destroyed).length;
      if (open > 0) throw new Error(`${open} event streams still open`);
    });
  return { ...listening, servers, streaming, left };
}
