import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import { CogitatorServer } from '../server.js';
import type { CogitatorServerConfig } from '../types.js';
import { serve } from './local-server.js';
import { CONFORMANCE_NAMES, sendConformanceRequest } from '@cogitator-ai/server-shared';
import {
  AGUIConformanceRuntime,
  AGUI_CONFORMANCE_THREAD,
  aguiConformanceInput,
  runAGUIConformance,
} from '@cogitator-ai/server-shared/agui';

type Cogitator = CogitatorServerConfig['cogitator'];
type Config = NonNullable<CogitatorServerConfig['config']>;
type Overrides = Partial<CogitatorServerConfig> & Pick<Config, 'auth' | 'authorizeThread' | 'deps'>;

const agents = {
  [CONFORMANCE_NAMES.agent]: { name: CONFORMANCE_NAMES.agent, config: { tools: [] } },
} as unknown as NonNullable<Overrides['agents']>;

const PATH = `/agents/${CONFORMANCE_NAMES.agent}/agui`;

async function start(runtime: object, overrides: Overrides = {}) {
  const { auth, authorizeThread, deps, ...options } = overrides;
  const app = express();
  await new CogitatorServer({
    app,
    cogitator: runtime as Cogitator,
    agents,
    ...options,
    config: { basePath: '/api', sseHeartbeatMs: 0, auth, authorizeThread, deps },
  }).init();
  const { port } = (await serve(app)).address() as AddressInfo;
  return (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}/api${path}`, init);
}

function agui(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

describe('AG-UI route', () => {
  it('streams AG-UI events for a run and its resume', async () => {
    const runtime = new AGUIConformanceRuntime();
    const request = await start(runtime);
    const problems = await runAGUIConformance(runtime, (sent) =>
      sendConformanceRequest(sent, request)
    );
    expect(problems).toEqual([]);
  });

  it('runs and resumes as the caller with the deps of the server, only on a thread it may use', async () => {
    const runtime = new AGUIConformanceRuntime();
    const request = await start(runtime, {
      auth: (req) => ({ userId: String(req.headers['x-user']) }),
      authorizeThread: (auth, threadId) =>
        auth?.userId === 'ada' && threadId === AGUI_CONFORMANCE_THREAD,
      deps: (req) => ({ tenant: String(req.headers['x-user']) }),
    });
    const send = async (user: string, resume?: string) => {
      const res = await request(PATH, agui(aguiConformanceInput(resume), { 'x-user': user }));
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

  it('stops the run when the client leaves', async () => {
    const runtime = new AGUIConformanceRuntime();
    let started!: (signal: AbortSignal) => void;
    const running = new Promise<AbortSignal>((resolve) => (started = resolve));
    runtime.run = (_agent, options) =>
      new Promise((_, reject) => {
        options.signal!.addEventListener('abort', () => reject(new Error('aborted')));
        started(options.signal!);
      });
    const request = await start(runtime);
    const client = new AbortController();
    const answer = request(PATH, { ...agui(aguiConformanceInput()), signal: client.signal })
      .then((res) => res.text())
      .catch(() => undefined);

    const signal = await running;
    expect(signal.aborted).toBe(false);
    client.abort();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    await answer;
  });
});
