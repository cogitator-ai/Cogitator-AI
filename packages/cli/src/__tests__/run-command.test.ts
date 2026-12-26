import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { runCommand } from '../commands/run.js';

const CONFIG = `llm:
  providers:
    ollama:
      baseUrl: http://ollama.example
      apiKey: \${OLLAMA_API_KEY}
      headers:
        X-Gateway-Key: \${GATEWAY_KEY}
`;

interface OllamaRequest {
  url: string;
  headers: Headers;
  messages: string[];
}

describe('cogitator run', () => {
  let dir: string;
  let requests: OllamaRequest[];
  let models: string[];
  let stdout: string;
  let stderr: string;

  const run = (...args: string[]) => runCommand.parseAsync(args, { from: 'user' });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-run-'));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    for (const key of Object.keys(process.env)) {
      if (/^(COGITATOR_|OLLAMA_|GATEWAY_)/.test(key)) vi.stubEnv(key, undefined);
    }
    vi.stubEnv('OLLAMA_API_KEY', undefined);
    vi.stubEnv('GATEWAY_KEY', undefined);
    vi.stubEnv('COGITATOR_SESSIONS_DB', join(dir, 'kept', 'sessions.db'));
    writeFileSync(join(dir, 'cogitator.yml'), CONFIG);
    writeFileSync(join(dir, '.env'), 'OLLAMA_API_KEY=from-file\nGATEWAY_KEY=secret\n');

    requests = [];
    models = ['qwen3:8b'];
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        stream?: boolean;
        messages?: { role: string; content: string }[];
      };
      const messages = (body.messages ?? [])
        .filter((message) => message.role === 'user')
        .map((message) => message.content);
      requests.push({ url, headers: new Headers(init?.headers), messages });
      if (url.endsWith('/api/tags')) {
        return Response.json({
          models: models.map((name) => ({ name, size: 1, modified_at: '' })),
        });
      }
      if (messages.includes('fail')) return new Response('{"error":"no memory"}', { status: 400 });
      const reply = {
        model: 'qwen3:8b',
        message: { role: 'assistant', content: `answer ${messages.length}` },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 1,
        eval_count: 1,
      };
      return new Response(`${JSON.stringify(reply)}\n`);
    });

    stdout = '';
    stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encoding, done) => {
      stdout += String(chunk);
      const written = typeof encoding === 'function' ? encoding : done;
      written?.();
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      stdout += `${args.map(String).join(' ')}\n`;
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      stderr += `${args.map(String).join(' ')}\n`;
    });
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(
      Readable.from([]) as unknown as typeof process.stdin
    );
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['whole', ['--no-stream']],
    ['as it streams', []],
  ])(
    'prints the answer %s, from the server and with the keys of the config',
    async (_how, flags) => {
      await run(...flags, 'hello');

      expect(stdout).toContain('answer 1\n');
      expect(requests.map((request) => request.url)).toEqual([
        'http://ollama.example/api/tags',
        'http://ollama.example/api/chat',
      ]);
      for (const { headers } of requests) {
        expect(headers.get('x-gateway-key')).toBe('secret');
        expect(headers.get('authorization')).toBe('Bearer from-file');
      }
    }
  );

  it('keeps the session of -p for --resume, and prints only the answers', async () => {
    await run('-p', '--session-id', 'talk', 'one');
    await run('-p', '--resume', 'talk', 'two');
    expect(stdout).toBe('answer 1\nanswer 2\n');
    expect(requests.at(-1)?.messages).toEqual(['one', 'two']);
  });

  it('keeps nothing on disk with --no-session-persistence', async () => {
    await run('-p', '--no-session-persistence', 'one');
    expect(stdout).toBe('answer 1\n');
    expect(existsSync(join(dir, 'kept'))).toBe(false);
  });

  it('exits 1 with the reason when the model fails', async () => {
    await run('--no-stream', 'fail');
    expect(process.exitCode).toBe(1);
    expect(stdout + stderr).toContain('no memory');
    expect(stdout).not.toContain('answer 1');
  });

  it('never runs on another config than the one it was given', async () => {
    await expect(run('--config', join(dir, 'other.yml'), 'hello')).rejects.toThrow(
      'Config file not found'
    );
    vi.stubEnv('COGITATOR_CONFIG', join(dir, 'other.yml'));
    await expect(run('hello')).rejects.toThrow('COGITATOR_CONFIG points to a missing file');
    expect(requests).toEqual([]);
  });

  it('says how to name a model when there is none', async () => {
    models = [];
    await expect(run('hello')).rejects.toMatchObject({
      message: 'No model specified and no Ollama models found',
      hints: expect.arrayContaining([expect.stringContaining('ollama pull')]),
    });
  });
});
