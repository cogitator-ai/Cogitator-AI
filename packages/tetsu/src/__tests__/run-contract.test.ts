import { afterEach, describe, expect, test } from 'bun:test';
import { createApp, group } from '@tetsujs/core';
import { serve } from '@tetsujs/core/testing';
import { cogitatorController } from '../index.js';
import type { CogitatorDeps } from '../index.js';
import { chatAgent, deferred, fakeCogitator, json, runResult } from './helpers.js';

function app(deps: CogitatorDeps) {
  return createApp({
    routes: group('/cogitator', { children: [cogitatorController(deps)] }),
    reportError: () => {},
  });
}

describe('blank input', () => {
  const { cogitator, run } = fakeCogitator();
  const request = serve(app({ cogitator, agents: { chat: chatAgent() }, swarms: {} }));

  test.each(['/cogitator/agents/chat/run', '/cogitator/agents/chat/stream'])(
    'is refused on %s before the model is called',
    async (path) => {
      for (const input of ['', '   ', '\n\t ']) {
        const res = await request(path, json({ input }));
        expect(res.status).toBe(422);
        const body = (await res.json()) as { error: string; issues: Array<{ path: string[] }> };
        expect(body.error).toBe('VALIDATION_FAILED');
        expect(body.issues.map((issue) => issue.path.join('.'))).toEqual(['body.input']);
      }
      expect(run).not.toHaveBeenCalled();
    }
  );
});

describe('SSE heartbeat', () => {
  test('writes comments while a run is silent', async () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { cogitator } = fakeCogitator(async () => {
      await released;
      return runResult();
    });
    const request = serve(app({ cogitator, agents: { chat: chatAgent() }, sseHeartbeatMs: 20 }));
    const res = await request('/cogitator/agents/chat/stream', json({ input: 'hi' }));
    const pings = (text: string) => text.match(/^: ping$/gm)?.length ?? 0;
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of res.body ?? []) {
      text += decoder.decode(chunk, { stream: true });
      if (pings(text) >= 3) release();
    }
    expect(pings(text)).toBeGreaterThanOrEqual(3);
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  test('refuses an invalid interval when the controller is built', () => {
    const { cogitator } = fakeCogitator();
    expect(() => cogitatorController({ cogitator, sseHeartbeatMs: -1 })).toThrow(RangeError);
  });
});

/**
 * Bun checks idle timeouts on a 4 s tick and cuts at once below `idleTimeout: 5`, so the
 * server below cuts a connection silent for 8 s.
 */
const IDLE_TIMEOUT_S = 5;

describe('the idle timeout of Bun.serve', () => {
  const servers: Array<{ stop(force?: boolean): Promise<void> }> = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.stop(true);
  });

  function listen(deps: CogitatorDeps): string {
    const server = Bun.serve({
      ...app(deps),
      port: 0,
      hostname: '127.0.0.1',
      idleTimeout: IDLE_TIMEOUT_S,
    });
    servers.push(server);
    return `http://127.0.0.1:${server.port}/cogitator`;
  }

  /** A server whose run stays silent until `silence` ends, and when that run started */
  function silentServer(silence: Promise<void>, deps: Partial<CogitatorDeps> = {}) {
    const started = deferred<void>();
    const { cogitator } = fakeCogitator(async () => {
      started.resolve();
      await silence;
      return runResult();
    });
    const base = listen({ cogitator, agents: { chat: chatAgent() }, ...deps });
    return { base, started: started.promise };
  }

  test('cuts neither a JSON run nor a stream that stays silent past the cut of an unguarded one', async () => {
    const silence = deferred<void>();
    const jsonRun = silentServer(silence.promise);
    const guarded = silentServer(silence.promise, { sseHeartbeatMs: 1_000 });
    const unguarded = silentServer(silence.promise, { sseHeartbeatMs: 0 });

    const run = fetch(`${jsonRun.base}/agents/chat/run`, json({ input: 'hi' }));
    const stream = fetch(`${guarded.base}/agents/chat/stream`, json({ input: 'hi' }));
    await Promise.all([jsonRun.started, guarded.started]);

    const cut = await fetch(`${unguarded.base}/agents/chat/stream`, json({ input: 'hi' }));
    expect(await cut.text().catch(() => 'cut')).not.toContain('"type":"finish"');
    silence.resolve();

    const answer = await run;
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ output: 'hello world' });
    const text = await (await stream).text();
    expect(text).toContain('"type":"finish"');
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  }, 30_000);
});
