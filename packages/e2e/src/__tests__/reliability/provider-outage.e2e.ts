import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, Cogitator } from '@cogitator-ai/core';

const line = (content: string, done: boolean) =>
  `${JSON.stringify({
    model: 'mock',
    created_at: new Date().toISOString(),
    message: { role: 'assistant', content },
    done,
    ...(done && { prompt_eval_count: 10, eval_count: 5 }),
  })}\n`;

describe('Reliability: a run while its provider is failing', () => {
  const agent = new Agent({ name: 'retrier', model: 'ollama/mock', instructions: 'x' });
  let server: http.Server;
  let cogitator: Cogitator;
  let requests: number;
  let failures: number;
  let answer: (res: http.ServerResponse) => void;

  beforeEach(async () => {
    requests = 0;
    server = http.createServer((_req, res) => {
      if (++requests <= failures) {
        res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '0' });
        res.end('overloaded');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      answer(res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cogitator = new Cogitator({
      llm: {
        providers: {
          ollama: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
        },
        retry: { baseDelay: 10, maxDelay: 20 },
      },
    });
  });

  afterEach(async () => {
    await cogitator.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('answers once the 503s are over', async () => {
    failures = 2;
    answer = (res) => res.end(line('recovered', true));

    expect((await cogitator.run(agent, { input: 'hi' })).output).toBe('recovered');
    expect(requests).toBe(3);
  });

  it('retries a stream that has not started', async () => {
    failures = 1;
    answer = (res) => {
      res.write(line('stream', false));
      res.end(line('ed', true));
    };
    const tokens: string[] = [];

    const result = await cogitator.run(agent, {
      input: 'hi',
      stream: true,
      onToken: (token) => tokens.push(token),
    });

    expect(result.output).toBe('streamed');
    expect(tokens).toEqual(['stream', 'ed']);
    expect(requests).toBe(2);
  });

  it('fails without repeating a stream that broke after its first token', async () => {
    failures = 0;
    const tokens: string[] = [];
    answer = (res) => res.write(line('half', false));

    await expect(
      cogitator.run(agent, {
        input: 'hi',
        stream: true,
        onToken: (token) => {
          tokens.push(token);
          server.closeAllConnections();
        },
      })
    ).rejects.toThrow();

    expect(tokens).toEqual(['half']);
    expect(requests).toBe(1);
  });
});
