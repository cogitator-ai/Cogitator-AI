import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { AssistantConfigSchema, RuntimeBuilder, type BuiltRuntime } from '@cogitator-ai/channels';
import { startFakeOllama, type FakeMessage, type FakeOllama } from '../../helpers/fake-ollama';

const MODEL = 'qwen3.5:4b';
const TOKEN = 'webchat-e2e-token';

let fake: FakeOllama | undefined;
let runtime: BuiltRuntime | undefined;
let dir: string | undefined;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await runtime?.cleanup();
  runtime = undefined;
  await fake?.close();
  fake = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** The assistant of `cogitator up`, from its config and environment to a WebChat port */
async function up(): Promise<number> {
  const port = await freePort();
  const config = AssistantConfigSchema.parse({
    name: 'jeeves',
    personality: 'You are a butler.',
    llm: { provider: 'ollama', model: MODEL },
    channels: { webchat: { port } },
    memory: { adapter: 'sqlite', path: join(dir!, 'memory.db'), autoExtract: false },
    stream: { flushInterval: 20, minChunkSize: 1 },
  });
  runtime = await new RuntimeBuilder(config, {
    OLLAMA_URL: fake!.url,
    WEBCHAT_TOKEN: TOKEN,
  }).build();
  await runtime.gateway.start();
  return port;
}

type Frame = Record<string, unknown>;

async function connect(port: number, token: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  sockets.push(socket);
  const frames: Frame[] = [];
  const closed = new Promise<number>((resolve) => socket.once('close', resolve));
  socket.on('message', (data) => frames.push(JSON.parse(String(data)) as Frame));
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  await vi.waitFor(() => expect(frames.length).toBeGreaterThan(0), 5_000);
  /** What the page shows for the answers so far: each message with its last edit */
  const shown = () => {
    const texts = new Map<unknown, unknown>();
    for (const frame of frames) {
      if (frame.type === 'message' || frame.type === 'edit') texts.set(frame.id, frame.text);
    }
    return [...texts.values()];
  };
  return { frames, shown, closed, say: (frame: Frame) => socket.send(JSON.stringify(frame)) };
}

const system = (messages: FakeMessage[]) => messages[0]!.content;

describe('An assistant built from its config', () => {
  it('answers a browser over WebSocket and still knows the user after a restart', async () => {
    dir = mkdtempSync(join(tmpdir(), 'assistant-e2e-'));
    fake = await startFakeOllama(
      (messages) => {
        const last = messages.at(-1)!;
        if (last.role === 'tool') return { content: 'Very good, I will remember that.' };
        if (last.content.includes('My name is Ada')) {
          return {
            toolCalls: [
              {
                name: 'remember',
                arguments: {
                  fact: 'The user is called Ada',
                  isCoreFact: true,
                  coreFactKey: 'name',
                  quote: 'My name is Ada',
                },
              },
            ],
          };
        }
        return { content: 'At your service.' };
      },
      [MODEL]
    );

    const page = await connect(await up(), TOKEN);
    page.say({ id: 'q1', text: 'My name is Ada' });
    await vi.waitFor(
      () => expect(page.shown()).toEqual(['Very good, I will remember that.']),
      5_000
    );
    expect(page.frames[0]).toMatchObject({ type: 'connected' });
    expect(page.frames.find((frame) => frame.type === 'message')).toMatchObject({ replyTo: 'q1' });
    expect(system(fake.requests[0]!.messages)).toContain('You are a butler.');
    expect(system(fake.requests[0]!.messages)).not.toContain('Ada');
    await runtime!.cleanup();
    expect(await page.closed).toBe(1001);

    const later = await connect(await up(), TOKEN);
    later.say({ text: 'Good morning' });
    await vi.waitFor(() => expect(later.shown()).toEqual(['At your service.']), 5_000);
    expect(system(fake.requests.at(-1)!.messages)).toMatch(/What I know about the user\n.*Ada/);
  });

  it('turns away a browser with the wrong token before the model hears of it', async () => {
    dir = mkdtempSync(join(tmpdir(), 'assistant-e2e-'));
    fake = await startFakeOllama(() => ({ content: 'At your service.' }), [MODEL]);

    const page = await connect(await up(), 'guess');
    page.say({ text: 'Let me in' });

    expect(await page.closed).toBe(1008);
    expect(page.frames).toEqual([{ type: 'error', message: 'unauthorized' }]);
    expect(fake.requests).toEqual([]);
  });
});
