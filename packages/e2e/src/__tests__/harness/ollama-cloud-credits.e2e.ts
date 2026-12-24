import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dropOllamaCloudKeyWithoutCredits } from '../../helpers/ollama-cloud-credits';

interface ChatRequest {
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: unknown;
}

describe('e2e harness: Ollama Cloud credits', () => {
  let server: Server | undefined;

  const serve = async (status: number) => {
    const requests: ChatRequest[] = [];
    const started = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        requests.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    server = started;
    await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', resolve));
    const { port } = started.address() as AddressInfo;
    return { baseUrl: `http://127.0.0.1:${port}`, requests };
  };

  const probe = async (env: NodeJS.ProcessEnv, baseUrl: string) => {
    const warnings: string[] = [];
    const dropped = await dropOllamaCloudKeyWithoutCredits({
      env,
      baseUrl,
      warn: (message) => warnings.push(message),
    });
    return { dropped, warnings };
  };

  afterEach(async () => {
    const running = server;
    server = undefined;
    if (!running) return;
    running.closeAllConnections();
    await new Promise<void>((resolve) => running.close(() => resolve()));
  });

  it('drops the key and warns when the account is out of credits', async () => {
    const { baseUrl, requests } = await serve(402);
    const env: NodeJS.ProcessEnv = { OLLAMA_API_KEY: 'cloud-key', TEST_OLLAMA: 'true' };

    const { dropped, warnings } = await probe(env, baseUrl);

    expect(dropped).toBe(true);
    expect(env).toEqual({ TEST_OLLAMA: 'true' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/out of credits \(402\)/);
    expect(warnings[0]).not.toContain('cloud-key');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: '/api/chat',
      headers: { authorization: 'Bearer cloud-key' },
      body: { model: 'gpt-oss:20b', stream: false, options: { num_predict: 1 } },
    });
  });

  it.each([200, 401, 404, 429, 500])('keeps the key when the answer is %i', async (status) => {
    const { baseUrl } = await serve(status);
    const env: NodeJS.ProcessEnv = { OLLAMA_API_KEY: 'cloud-key' };

    expect(await probe(env, baseUrl)).toEqual({ dropped: false, warnings: [] });
    expect(env.OLLAMA_API_KEY).toBe('cloud-key');
  });

  it('keeps the key when Ollama Cloud does not answer', async () => {
    const { baseUrl } = await serve(200);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
    const env: NodeJS.ProcessEnv = { OLLAMA_API_KEY: 'cloud-key' };

    expect(await probe(env, baseUrl)).toEqual({ dropped: false, warnings: [] });
    expect(env.OLLAMA_API_KEY).toBe('cloud-key');
  });

  it('asks nothing without a key', async () => {
    const { baseUrl, requests } = await serve(402);

    expect(await probe({ OLLAMA_API_KEY: '' }, baseUrl)).toEqual({ dropped: false, warnings: [] });
    expect(requests).toEqual([]);
  });
});
