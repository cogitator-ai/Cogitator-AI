import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, Cogitator } from '@cogitator-ai/core';

interface Order {
  id: string;
  body: Record<string, unknown>;
  status: 'queued' | 'completed' | 'cancelled';
  polls: number;
}

/** OpenAI's Responses API as far as completion windows go, its statuses as the real one gives them */
class FakeOpenAI {
  readonly orders: Order[] = [];
  /** Whether orders are answered, or stay in the queue */
  answers = true;
  private server!: Server;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        const [, id, action] = /^\/v1\/responses(?:\/([^/?]+))?(?:\/(\w+))?/.exec(req.url!)!;
        let order = this.orders.find((item) => item.id === id);
        if (req.method === 'POST' && !id) {
          const body = JSON.parse(raw) as Record<string, unknown>;
          order = { id: `resp_${this.orders.length + 1}`, body, status: 'queued', polls: 0 };
          this.orders.push(order);
        } else if (order && action === 'cancel') {
          order.status = 'cancelled';
        } else if (order) {
          order.polls++;
          if (this.answers && order.status === 'queued') order.status = 'completed';
        }
        res.writeHead(order ? 200 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify(order ? this.response(order) : { error: { message: 'not found' } }));
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private response({ id, status, body }: Order) {
    const done = status === 'completed';
    return {
      id,
      object: 'response',
      status,
      error: null,
      incomplete_details: null,
      model: body.model,
      background: true,
      service_tier: 'default',
      store: body.store,
      output: done
        ? [
            {
              type: 'message',
              id: 'msg_1',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'pong', annotations: [] }],
            },
          ]
        : [],
      usage: done ? { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 } : null,
    };
  }
}

const agent = new Agent({
  id: 'nightly',
  name: 'nightly',
  model: 'openai/gpt-6-luna',
  instructions: 'Answer in one word.',
});

describe('Core: completion windows over the OpenAI API', () => {
  let openai: FakeOpenAI;
  let dir: string;
  const open: Cogitator[] = [];

  beforeAll(() => {
    vi.stubEnv('OPENAI_LOG', 'off');
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'e2e-window-'));
    openai = new FakeOpenAI();
    await openai.start();
  });
  afterEach(async () => {
    await Promise.all(open.splice(0).map((cog) => cog.close()));
    await openai.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const process = (durable = false): Cogitator => {
    const cog = new Cogitator({
      llm: {
        providers: { openai: { apiKey: 'test', baseUrl: openai.url, api: 'responses' } },
        pricing: { 'openai/gpt-6-luna': { input: 1, output: 10 } },
      },
      memory: { adapter: 'sqlite', sqlite: { path: join(dir, 'memory.db') } },
      ...(durable && { durable: { owner: 'host-a', takeoverOnRestart: true } }),
    });
    open.push(cog);
    return cog;
  };

  it('waits for a cheaper answer and streams it whole', async () => {
    const tokens: string[] = [];
    const result = await process().run(agent, {
      input: 'ping',
      completionWindow: '8h',
      stream: true,
      onToken: (token) => tokens.push(token),
    });

    expect(result.output).toBe('pong');
    expect(tokens).toEqual(['pong']);
    expect(result.usage.cost).toBeCloseTo(0.002 * 0.6, 10);
    expect(openai.orders[0]?.body).toMatchObject({
      background: true,
      store: false,
      background_options: { completion_window: '8h', continuation_id: result.runId },
    });
  });

  it('fetches the answer a process ordered before it stopped', async () => {
    openai.answers = false;
    const first = process(true);
    first
      .run(agent, { input: 'ping', threadId: 't', completionWindow: '2h' })
      .catch(() => undefined);
    await vi.waitFor(() => expect(openai.orders[0]?.polls).toBeGreaterThan(0), { timeout: 10_000 });
    await first.close();

    openai.answers = true;
    const { resumed } = await process(true).recoverRuns({ agents: [agent] });
    expect((await resumed[0]!.handle.result).output).toBe('pong');
    expect(openai.orders).toHaveLength(1);
    expect(openai.orders[0]?.body.store).toBe(true);
  });

  it('cancels the answer with the run', async () => {
    openai.answers = false;
    const handle = process().start(agent, { input: 'ping', completionWindow: '2h' });
    await vi.waitFor(() => expect(openai.orders).toHaveLength(1));
    handle.abort('enough');
    await expect(handle.result).rejects.toThrow('enough');
    await vi.waitFor(() => expect(openai.orders[0]?.status).toBe('cancelled'));
  });
});
