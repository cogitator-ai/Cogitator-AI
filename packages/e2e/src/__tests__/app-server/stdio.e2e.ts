import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  APP_SERVER_ERROR_CODES,
  APP_SERVER_PROTOCOL_VERSION,
  AppServerClient,
  AppServerClientError,
  type Turn,
  type TurnEventNotification,
} from '@cogitator-ai/app-server/client';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const CLI = fileURLToPath(new URL('../../../../cli/dist/index.js', import.meta.url));
const SCRATCH_ROOT = fileURLToPath(new URL('../../../.tmp-app-server-e2e', import.meta.url));

interface Served {
  client: AppServerClient;
  child: ChildProcessWithoutNullStreams;
  stdoutLines: string[];
  stderr: () => string;
  exited: Promise<number | null>;
  completed(turnId: string): Promise<Turn>;
  events: TurnEventNotification[];
}

function serve(args: string[], cwd: string, env: NodeJS.ProcessEnv): Served {
  const child = spawn(process.execPath, [CLI, 'app-server', ...args], {
    cwd,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...env },
  });
  const stdoutLines: string[] = [];
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const lines = createInterface({ input: child.stdout });
  const listeners: Array<(line: string) => void> = [];
  lines.on('line', (line) => {
    stdoutLines.push(line);
    for (const listener of listeners) listener(line);
  });
  const client = new AppServerClient({
    send: (line) => child.stdin.write(`${line}\n`),
    onLine: (callback) => listeners.push(callback),
    close: () => child.stdin.end(),
  });
  const done = new Map<string, Turn>();
  client.on('turn/completed', ({ turn }) => done.set(turn.id, turn));
  const events: TurnEventNotification[] = [];
  client.on('turn/event', (event) => events.push(event));
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return {
    client,
    child,
    stdoutLines,
    stderr: () => stderr,
    exited,
    events,
    async completed(turnId) {
      const deadline = Date.now() + 90_000;
      while (!done.has(turnId)) {
        if (Date.now() > deadline) throw new Error(`turn ${turnId} did not complete: ${stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return done.get(turnId)!;
    },
  };
}

async function initialize(client: AppServerClient) {
  return client.initialize({
    protocolVersion: APP_SERVER_PROTOCOL_VERSION,
    clientInfo: { name: 'e2e', version: '1' },
  });
}

describe('cogitator app-server over stdio (fake Ollama)', () => {
  let ollama: FakeOllama;
  let workDir: string;
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    mkdirSync(SCRATCH_ROOT, { recursive: true });
    ollama = await startFakeOllama(
      (messages) => ({ content: `echo: ${messages.at(-1)?.content}` }),
      ['fake-model']
    );
  });

  afterAll(async () => {
    await ollama.close();
    rmSync(SCRATCH_ROOT, { recursive: true, force: true });
  });

  beforeEach(() => {
    workDir = mkdtempSync(join(SCRATCH_ROOT, 'run-'));
    env = {
      OLLAMA_URL: ollama.url,
      OLLAMA_HOST: '',
      OLLAMA_API_KEY: '',
      COGITATOR_MODEL: '',
      COGITATOR_SESSIONS_DB: join(workDir, 'sessions.db'),
    };
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('runs a turn with only protocol lines on stdout, in a thread a later process resumes', async () => {
    const served = serve(['-m', 'ollama/fake-model'], workDir, env);
    const early = await served.client.threadList().catch((error: unknown) => error);
    expect(early).toBeInstanceOf(AppServerClientError);
    expect((early as AppServerClientError).code).toBe(APP_SERVER_ERROR_CODES.notInitialized);

    const init = await initialize(served.client);
    expect(init.agents).toEqual([{ name: 'default', model: 'ollama/fake-model', default: true }]);
    const { thread } = await served.client.threadStart({ threadId: 'e2e-thread' });
    const { turn } = await served.client.turnStart({
      threadId: thread.id,
      input: [{ type: 'text', text: 'hello there' }],
    });
    const done = await served.completed(turn.id);
    expect(done.status).toBe('completed');
    expect(done.output).toBe('echo: hello there');
    expect(done.usage).toMatchObject({ inputTokens: 12, outputTokens: 7, totalTokens: 19 });
    const deltas = served.events.flatMap(({ event }) =>
      event.type === 'text-delta' ? [event.delta] : []
    );
    expect(deltas.join('')).toBe('echo: hello there');

    served.client.close();
    expect(await served.exited).toBe(0);
    for (const line of served.stdoutLines) {
      expect(() => JSON.parse(line) as unknown).not.toThrow();
    }

    const later = serve(['-m', 'ollama/fake-model'], workDir, env);
    await initialize(later.client);
    const listed = await later.client.threadList();
    expect(listed.threads.map((t) => t.id)).toEqual(['e2e-thread']);
    const resumed = await later.client.threadResume({ threadId: 'e2e-thread' });
    expect(resumed.messages.map((m) => m.text)).toEqual(['hello there', 'echo: hello there']);
    const fork = await later.client.threadFork({ threadId: 'e2e-thread', newThreadId: 'fork' });
    expect(fork.thread.forkedFrom).toBe('e2e-thread');
    later.client.close();
    await later.exited;
  });

  it('writes the typed client and the JSON Schema', () => {
    const outDir = join(workDir, 'gen');
    for (const sub of ['generate-ts', 'generate-json-schema']) {
      const result = spawnSync(process.execPath, [CLI, 'app-server', sub, '--out', outDir], {
        encoding: 'utf-8',
      });
      expect(result.status).toBe(0);
    }
    const ts = readFileSync(join(outDir, 'cogitator-app-server.ts'), 'utf-8');
    expect(ts).toContain('export class AppServerClient');
    const schema = JSON.parse(
      readFileSync(join(outDir, 'cogitator-app-server.schema.json'), 'utf-8')
    ) as { 'x-methods': Record<string, unknown> };
    expect(Object.keys(schema['x-methods'])).toContain('turn/start');
  });
});
