import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  hasOllamaModel,
  listOllamaModels,
  pullOllamaModel,
  resolveOllamaUrl,
} from '../kit/ollama.js';
import { ollamaModelChoices } from '../kit/models.js';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('resolveOllamaUrl', () => {
  it('uses the variable the generated project reads, then the default', () => {
    expect(resolveOllamaUrl({ OLLAMA_BASE_URL: 'http://gpu:11434/' })).toBe('http://gpu:11434');
    expect(resolveOllamaUrl({ OLLAMA_BASE_URL: 'https://ollama.example.com' })).toBe(
      'https://ollama.example.com'
    );
    expect(resolveOllamaUrl({ OLLAMA_BASE_URL: 'gpu-box' })).toBe('http://gpu-box:11434');
    expect(resolveOllamaUrl({})).toBe('http://localhost:11434');
  });

  it('ignores OLLAMA_HOST, where the server listens and which the project never reads', () => {
    expect(resolveOllamaUrl({ OLLAMA_HOST: '0.0.0.0' })).toBe('http://localhost:11434');
    expect(resolveOllamaUrl({ OLLAMA_HOST: 'gpu-box:11500' })).toBe('http://localhost:11434');
  });

  it('reads a URL with a long run of slashes in linear time', () => {
    const url = `http://gpu${'/'.repeat(50_000)}a`;
    const started = performance.now();
    expect(resolveOllamaUrl({ OLLAMA_BASE_URL: `${url}//` })).toBe(url);
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe('listOllamaModels', () => {
  it('returns the installed model names', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ models: [{ name: 'qwen3.5:9b', size: 6_600_000_000 }] }))
    );

    expect(await listOllamaModels('http://localhost:11434')).toEqual([
      { name: 'qwen3.5:9b', size: 6_600_000_000 },
    ]);
  });

  it.each([
    ['refuses', () => new Response('{"models":[]}', { status: 401 })],
    ['does not answer JSON', () => new Response('<html></html>')],
  ])('does not take a server that %s for an Ollama without models', async (_case, answer) => {
    vi.stubGlobal('fetch', async () => answer());
    expect(await listOllamaModels('http://localhost:11434')).toBeUndefined();
  });
});

describe('hasOllamaModel', () => {
  const installed = [
    { name: 'llama3.2:latest', size: 1 },
    { name: 'qwen3.5:9b', size: 1 },
  ];

  it('matches an exact tag and the implicit latest tag', () => {
    expect(hasOllamaModel(installed, 'qwen3.5:9b')).toBe(true);
    expect(hasOllamaModel(installed, 'llama3.2')).toBe(true);
    expect(hasOllamaModel(installed, 'qwen3:8b')).toBe(false);
  });
});

describe('pullOllamaModel', () => {
  it('reports progress and resolves on success', async () => {
    const body = [
      '{"status":"pulling manifest"}',
      '{"status":"downloading","completed":50,"total":100}',
      '{"status":"success"}',
      '',
    ].join('\n');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body))
    );
    const progress: string[] = [];

    await pullOllamaModel('http://localhost:11434', 'qwen3.5:9b', (status) =>
      progress.push(status)
    );

    expect(progress).toEqual(['pulling manifest', 'downloading 50%', 'success']);
  });

  it('reads lines that arrive in pieces, the last one without a line end', async () => {
    const bytes = new TextEncoder().encode('{"status":"загрузка"}\n{"status":"success"}');
    const pieces = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    vi.stubGlobal('fetch', async () => new Response(pieces));
    const progress: string[] = [];
    await pullOllamaModel('http://localhost:11434', 'x', (status) => progress.push(status));
    expect(progress).toEqual(['загрузка', 'success']);
  });

  it.each([
    ['names an error', () => new Response('{"error":"file does not exist"}\n'), 'does not exist'],
    ['is refused', () => new Response('{"status":"success"}', { status: 403 }), 'HTTP 403'],
    ['stops halfway', () => new Response('{"status":"downloading"}\n'), 'before it finished'],
  ])('fails when the download %s', async (_case, answer, message) => {
    vi.stubGlobal('fetch', async () => answer());
    await expect(pullOllamaModel('http://localhost:11434', 'nope:1b', () => {})).rejects.toThrow(
      message
    );
  });
});

describe('ollamaModelChoices', () => {
  it('offers the recommended model first, then the installed ones', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ models: [{ name: 'qwen2.5:0.5b', size: 397_000_000 }] }))
    );

    const { choices, source } = await ollamaModelChoices('http://localhost:11434');

    expect(source).toBe('ollama');
    expect(choices.map((c) => c.value)).toEqual(['qwen3.5:9b', 'qwen2.5:0.5b']);
    expect(choices[0].hint).toBe('recommended, not installed yet');
    expect(choices[1].hint).toBe('0.4 GB');
  });

  it('suggests small tool-calling models when Ollama is not running', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      })
    );

    const { choices, source } = await ollamaModelChoices('http://localhost:11434');

    expect(source).toBe('suggested');
    expect(choices[0]).toMatchObject({
      value: 'qwen3.5:9b',
      hint: 'recommended, Ollama is not running',
    });
    expect(choices.length).toBeGreaterThan(1);
  });
});
