import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatRequest } from '@cogitator-ai/types';
import { AnthropicBackend } from '../llm/anthropic';

interface Sent {
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const MESSAGE = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude',
  content: [{ type: 'text', text: 'hi' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

const EVENTS = [
  { type: 'message_start', message: { ...MESSAGE, content: [], stop_reason: null } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 1 },
  },
  { type: 'message_stop' },
];

describe('AnthropicBackend on the wire', () => {
  let server: Server;
  let baseUrl: string;
  let sent: Sent[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        sent.push({ headers: req.headers, body });
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(EVENTS.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(MESSAGE));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    sent = [];
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const request = (overrides: Partial<ChatRequest>): ChatRequest => ({
    model: 'claude-sonnet-5-6',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  });

  async function send(
    overrides: Partial<ChatRequest>,
    headers?: Record<string, string>
  ): Promise<Sent[]> {
    const backend = new AnthropicBackend({ apiKey: 'sk-test', baseUrl, headers, maxRetries: 0 });
    await backend.chat(request(overrides));
    for await (const chunk of backend.chatStream(request(overrides))) void chunk;
    expect(sent).toHaveLength(2);
    return sent;
  }

  it('uses the current API version, which takes no sampling parameters', async () => {
    for (const { headers, body } of await send({ temperature: 0.2, topP: 0.9 })) {
      expect(headers['anthropic-version']).toBe('2026-10-21');
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('top_p');
    }
  });

  it.each([
    [{ temperature: 0.2 }, { temperature: 0.2 }],
    [{ temperature: 0 }, { temperature: 0 }],
    [{ topP: 0.9 }, { top_p: 0.9 }],
  ])('keeps %j on a model that takes it, on the API version that does', async (set, expected) => {
    const signal = new AbortController().signal;
    for (const { headers, body } of await send({ model: 'claude-sonnet-4-6', signal, ...set })) {
      expect(headers['anthropic-version']).toBe('2023-06-01');
      expect(body).toMatchObject(expected);
    }
  });

  it('uses the current API version on such a model when nothing is set', async () => {
    for (const { headers } of await send({ model: 'claude-sonnet-4-6' })) {
      expect(headers['anthropic-version']).toBe('2026-10-21');
    }
  });

  it('sends the key as X-Api-Key, which gateways in front of the API read', async () => {
    for (const { headers } of await send({})) {
      expect(headers['x-api-key']).toBe('sk-test');
      expect(headers.authorization).toBeUndefined();
    }
  });

  it('lets the headers of the config replace the key, the authorization and the version', async () => {
    const custom = {
      'x-api-key': 'gateway-key',
      authorization: 'Bearer gateway-token',
      'anthropic-version': '2023-06-01',
    };
    for (const { headers } of await send({}, custom)) expect(headers).toMatchObject(custom);
  });

  it('keeps the version of the config on a request with a sampling parameter', async () => {
    const sampled = { model: 'claude-sonnet-4-6', temperature: 0.2 };
    for (const { headers } of await send(sampled, { 'Anthropic-Version': '2025-01-01' })) {
      expect(headers['anthropic-version']).toBe('2025-01-01');
    }
  });
});
