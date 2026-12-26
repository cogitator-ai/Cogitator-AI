import { describe, expect, test } from 'bun:test';
import { createApp, group } from '@tetsujs/core';
import { serve } from '@tetsujs/core/testing';
import { CONFORMANCE_NAMES, sendConformanceRequest } from '@cogitator-ai/server-shared';
import {
  AGUIConformanceRuntime,
  AGUI_CONFORMANCE_THREAD,
  aguiConformanceInput,
  runAGUIConformance,
} from '@cogitator-ai/server-shared/agui';
import { cogitatorController } from '../index.js';
import type { CogitatorDeps } from '../index.js';
import { deferred, json } from './helpers.js';

const PATH = `/api/agents/${CONFORMANCE_NAMES.agent}/agui`;

function serveAGUI(runtime: AGUIConformanceRuntime, options: Partial<CogitatorDeps> = {}) {
  return serve(
    createApp({
      routes: group('/api', {
        children: [
          cogitatorController({
            cogitator: runtime as unknown as CogitatorDeps['cogitator'],
            agents: {
              [CONFORMANCE_NAMES.agent]: { name: CONFORMANCE_NAMES.agent, config: { tools: [] } },
            } as unknown as CogitatorDeps['agents'],
            sseHeartbeatMs: 0,
            ...options,
          }),
        ],
      }),
      reportError: () => undefined,
    })
  );
}

describe('AG-UI route', () => {
  test('streams AG-UI events for a run and its resume', async () => {
    const runtime = new AGUIConformanceRuntime();
    const request = serveAGUI(runtime);

    const problems = await runAGUIConformance(
      runtime,
      (sent) => sendConformanceRequest(sent, (path, init) => request(`/api${path}`, init)),
      { statuses: { 400: 422 } }
    );
    expect(problems).toEqual([]);
  });

  test('runs and resumes as the caller with the deps of the server, only on a thread it may use', async () => {
    const runtime = new AGUIConformanceRuntime();
    const request = serveAGUI(runtime, {
      auth: (ctx) => ({ userId: ctx.req.headers.get('x-user') ?? undefined }),
      authorizeThread: (auth, threadId) =>
        auth?.userId === 'ada' && threadId === AGUI_CONFORMANCE_THREAD,
      deps: (ctx) => ({ tenant: ctx.req.headers.get('x-user') }),
    });
    const send = async (user: string, resume?: string) => {
      const init = json(aguiConformanceInput(resume));
      const res = await request(PATH, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), 'x-user': user },
      });
      await res.text();
      return res.status;
    };

    expect(await send('grace')).toBe(403);
    expect(runtime.aguiRuns).toEqual([]);

    expect(await send('ada')).toBe(200);
    expect(await send('grace', 'M')).toBe(403);
    expect(runtime.aguiResumes).toEqual([]);
    expect(await send('ada', 'M')).toBe(200);

    const caller = { userId: 'ada', deps: { tenant: 'ada' } };
    expect(runtime.aguiRuns).toMatchObject([caller]);
    expect(runtime.aguiResumes).toMatchObject([caller]);
  });

  test('stops the run when the client leaves', async () => {
    const runtime = new AGUIConformanceRuntime();
    const started = deferred<AbortSignal>();
    runtime.run = (_agent, options) =>
      new Promise((_, reject) => {
        options.signal!.addEventListener('abort', () => reject(new Error('aborted')));
        started.resolve(options.signal!);
      });
    const client = new AbortController();
    const answer = serveAGUI(runtime)(PATH, {
      ...json(aguiConformanceInput()),
      signal: client.signal,
    }).then((res) => res.text());
    answer.catch(() => undefined);

    const signal = await started.promise;
    expect(signal.aborted).toBe(false);
    client.abort();
    for (let i = 0; i < 400 && !signal.aborted; i++) await Bun.sleep(5);
    expect(signal.aborted).toBe(true);
  });
});
