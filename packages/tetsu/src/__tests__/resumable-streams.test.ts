import { describe, expect, test } from 'bun:test';
import { createApp, group } from '@tetsujs/core';
import { serve } from '@tetsujs/core/testing';
import {
  InMemoryStreamReplayStore,
  parseSseFrames,
  type NewStreamRecord,
  type StreamFrame,
  type StreamReplayStore,
} from '@cogitator-ai/server-shared';
import type { RunOptions } from '@cogitator-ai/types';
import { cogitatorController } from '../index.js';
import type { CogitatorDeps } from '../index.js';
import { chatAgent, deferred, fakeCogitator, json, runResult } from './helpers.js';

const PATH = '/cogitator/agents/chat/stream';

function serveCogitator(deps: CogitatorDeps) {
  return serve(
    createApp({ routes: group('/cogitator', { children: [cogitatorController(deps)] }) })
  );
}

/** A run that streams `Hel`, `lo`, waits for `release`, then streams ` again` and ends */
function gatedRun() {
  const release = deferred<void>();
  const started = deferred<AbortSignal>();
  const run = async (_agent: unknown, options: RunOptions) => {
    started.resolve(options.signal!);
    options.onToken?.('Hel');
    options.onToken?.('lo');
    await Promise.race([
      release.promise,
      new Promise<never>((_, reject) =>
        options.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        })
      ),
    ]);
    options.onToken?.(' again');
    return runResult({ output: 'Hello again', threadId: options.threadId });
  };
  return { run, release: () => release.resolve(), started: started.promise };
}

/** Starts a stream and reads `count` events of it, then drops the connection */
async function readThenDrop(
  request: ReturnType<typeof serveCogitator>,
  count: number
): Promise<StreamFrame[]> {
  const client = new AbortController();
  const res = await request(PATH, { ...json({ input: 'hi' }), signal: client.signal });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let frames: StreamFrame[] = [];
  while (frames.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    frames = parseSseFrames(text.slice(0, text.lastIndexOf('\n\n') + 2));
  }
  client.abort();
  await reader.cancel().catch(() => undefined);
  return frames.slice(0, count);
}

describe('resumable streams', () => {
  test('stops every run when the server shuts down', async () => {
    const { run, started } = gatedRun();
    const { cogitator } = fakeCogitator(run);
    const shutdown = new AbortController();
    const request = serveCogitator({
      cogitator,
      agents: { chat: chatAgent() },
      sseHeartbeatMs: 0,
      until: shutdown.signal,
      resumableStreams: true,
    });

    await readThenDrop(request, 1);
    const signal = await started;
    shutdown.abort();

    expect(signal.aborted).toBe(true);
  });

  test('lets the stream go when the client cancels the body while it is silent', async () => {
    const { run, started } = gatedRun();
    const { cogitator } = fakeCogitator(run);
    const request = serveCogitator({
      cogitator,
      agents: { chat: chatAgent() },
      sseHeartbeatMs: 0,
      resumableStreams: { detachedTimeoutMs: 1 },
    });
    const res = await request(PATH, json({ input: 'hi' }));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (parseSseFrames(text).length < 4) {
      text += decoder.decode((await reader.read()).value, { stream: true });
    }
    await reader.cancel();
    const signal = await started;

    for (let i = 0; i < 200 && !signal.aborted; i++) await Bun.sleep(5);
    expect(signal.aborted).toBe(true);
  });

  test('lets go of a stream whose client left while the store created it', async () => {
    const { run, started } = gatedRun();
    const { cogitator } = fakeCogitator(run);
    const memory = new InMemoryStreamReplayStore();
    const creating = deferred<void>();
    const released = deferred<void>();
    const store: StreamReplayStore = Object.assign(Object.create(memory) as StreamReplayStore, {
      create: async (stream: NewStreamRecord) => {
        creating.resolve();
        await released.promise;
        return memory.create(stream);
      },
    });
    const request = serveCogitator({
      cogitator,
      agents: { chat: chatAgent() },
      sseHeartbeatMs: 0,
      resumableStreams: { store, detachedTimeoutMs: 1 },
    });
    const client = new AbortController();
    const answer = request(PATH, { ...json({ input: 'hi' }), signal: client.signal }).catch(
      () => undefined
    );

    await creating.promise;
    client.abort();
    released.resolve();
    const signal = await started;
    await answer;

    for (let i = 0; i < 200 && !signal.aborted; i++) await Bun.sleep(5);
    expect(signal.aborted).toBe(true);
  });
});
