import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { modelsCommand } from '../commands/models.js';
import { statusCommand } from '../commands/status.js';

const CONFIG = `llm:
  defaultModel: ollama/qwen3:8b
  providers:
    ollama:
      baseUrl: http://config.example
      apiKey: config-key
      headers:
        X-Gateway-Key: secret
        authorization: Bearer custom
`;
const BROKEN_CONFIG = 'limits:\n  maxConcurrentRuns: not-a-number\n';
const MODEL = { name: 'qwen3:8b', size: 1, modified_at: '' };

describe('the Ollama server the commands talk to', () => {
  let dir: string;
  let fetchMock: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
  let printed: string[];
  let warned: string[];

  const COMMANDS = { models: modelsCommand, status: statusCommand };

  async function run(name: keyof typeof COMMANDS, ...args: string[]): Promise<unknown> {
    printed.length = 0;
    await COMMANDS[name].parseAsync([...args, '--json'], { from: 'user' });
    return JSON.parse(printed.join('\n'));
  }

  const request = () => {
    const [url, init] = fetchMock.mock.lastCall ?? [];
    return { url, headers: init?.headers };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-ollama-auth-'));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    for (const key of Object.keys(process.env)) {
      if (/^(COGITATOR_|OLLAMA_)/.test(key)) vi.stubEnv(key, undefined);
    }
    vi.stubEnv('PATH', dir);
    writeFileSync(join(dir, 'cogitator.yml'), CONFIG);
    fetchMock = vi.fn(async (url: string) =>
      url.endsWith('/api/pull')
        ? new Response('{"status":"success"}\n')
        : Response.json({ models: [MODEL] })
    );
    vi.stubGlobal('fetch', fetchMock);
    printed = [];
    warned = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => void printed.push(String(line)));
    vi.spyOn(console, 'error').mockImplementation(
      (...args: unknown[]) => void warned.push(args.map(String).join(' '))
    );
  });

  afterEach(() => {
    for (const command of Object.values(COMMANDS)) {
      command.setOptionValue('url', undefined);
      command.setOptionValue('pull', undefined);
    }
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('is the one of the config, with its key in place of a custom authorization', async () => {
    const headers = { 'X-Gateway-Key': 'secret', Authorization: 'Bearer config-key' };

    expect(await run('models')).toMatchObject({ models: [{ name: 'qwen3:8b' }] });
    expect(request()).toEqual({ url: 'http://config.example/api/tags', headers });

    expect(await run('status')).toMatchObject({
      ollama: { url: 'http://config.example', running: true },
    });
    expect(request()).toEqual({ url: 'http://config.example/api/tags', headers });

    expect(await run('models', '--pull', 'phi3')).toMatchObject({ model: 'phi3', pulled: true });
    expect(request()).toEqual({
      url: 'http://config.example/api/pull',
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  });

  it.each([
    ['without a key', undefined, {}],
    ['with OLLAMA_API_KEY', 'env-key', { Authorization: 'Bearer env-key' }],
  ])(
    'is the one --url names, which gets no credentials of the config: %s',
    async (_case, key, headers) => {
      vi.stubEnv('OLLAMA_API_KEY', key);
      vi.stubEnv('COGITATOR_CONFIG', 'missing.yml');
      await run('models', '--url', 'http://other.example');
      expect(request()).toEqual({ url: 'http://other.example/api/tags', headers });
    }
  );

  it('is the one of the environment, with a warning, when the config cannot be read', async () => {
    writeFileSync(join(dir, 'cogitator.yml'), BROKEN_CONFIG);
    vi.stubEnv('OLLAMA_BASE_URL', 'http://env.example');
    vi.stubEnv('OLLAMA_API_KEY', 'env-key');

    for (const name of ['models', 'status'] as const) {
      warned.length = 0;
      expect(JSON.stringify(await run(name))).toContain('http://env.example');
      expect(request()).toEqual({
        url: 'http://env.example/api/tags',
        headers: { Authorization: 'Bearer env-key' },
      });
      expect(warned.join('\n')).toContain('limits.maxConcurrentRuns');
    }
  });

  it('is not guessed for a download when the config cannot be read', async () => {
    writeFileSync(join(dir, 'cogitator.yml'), BROKEN_CONFIG);
    await expect(run('models', '--pull', 'qwen3:8b')).rejects.toThrow(
      /Cannot read the Ollama configuration: .*limits\.maxConcurrentRuns/
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is said to be stopped by status, and fails models, when it does not answer', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await run('status')).toMatchObject({
      ollama: { url: 'http://config.example', running: false },
    });
    await expect(run('models')).rejects.toThrow(
      'Cannot connect to Ollama at http://config.example: ECONNREFUSED'
    );
    await expect(run('models', '--pull', 'phi3')).rejects.toThrow('ECONNREFUSED');
  });
});
