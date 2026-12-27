import { createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { Agent, Cogitator, experimental_fileTriggerStores } from '@cogitator-ai/core';
import { CogitatorServer } from '@cogitator-ai/express';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const MODEL = 'qwen2.5:0.5b';
const CLI = fileURLToPath(new URL('../../../../cli/dist/index.js', import.meta.url));

const runtimes: Cogitator[] = [];
const dirs: string[] = [];
let server: Server | undefined;
let fake: FakeOllama;

beforeEach(async () => {
  fake = await startFakeOllama(() => ({ content: 'All good.' }), [MODEL]);
});

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  for (const cog of runtimes.splice(0)) await cog.close();
  await fake.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runtime(config: ConstructorParameters<typeof Cogitator>[0]): Cogitator {
  const cog = new Cogitator({
    llm: { providers: { ollama: { baseUrl: fake.url } } },
    memory: { adapter: 'memory' },
    ...config,
  });
  runtimes.push(cog);
  return cog;
}

function agentNamed(name: string): Agent {
  return new Agent({ name, model: `ollama/${MODEL}`, instructions: 'Report.' });
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cogitator-triggers-e2e-'));
  dirs.push(dir);
  return dir;
}

describe('triggers and routines of a running process', () => {
  it('a 6-field cron routine starts one session a second and its results land in the inbox', async () => {
    const agent = agentNamed('reporter');
    const cog = runtime({
      experimental_triggers: {
        agents: { reporter: agent },
        pollInterval: 200,
        routines: [
          {
            id: 'heartbeat',
            prompt: 'Say "alive" and nothing else.',
            target: { agent: 'reporter' },
            triggers: [{ kind: 'cron', cron: '* * * * * *' }],
          },
        ],
      },
    });
    const manager = cog.experimental_triggers!;
    await manager.start();
    await vi.waitFor(
      async () =>
        expect((await manager.inbox.list({ kind: 'result' })).length).toBeGreaterThanOrEqual(2),
      { timeout: 60_000, interval: 100 }
    );
    await manager.stop();
    await manager.idle();
    const runs = await manager.history({ routineId: 'heartbeat' });
    const completed = runs.filter((run) => run.status === 'completed');
    expect(completed.length).toBeGreaterThanOrEqual(2);
    expect(new Set(completed.map((run) => run.scheduledFor)).size).toBe(completed.length);
    expect(fake.requests).toHaveLength(completed.length);
    for (const run of completed) {
      expect(run.source).toBe('cron');
      expect(run.runId).toBe(`trg_heartbeat.cron.${run.scheduledFor}`);
      expect(run.scheduledFor! % 1000).toBe(0);
    }
  }, 90_000);

  it('a GitHub delivery signed locally reaches the routine through the express adapter', async () => {
    const secret = 'gh-e2e-secret';
    const agent = agentNamed('reviewer');
    const cog = runtime({
      experimental_triggers: {
        agents: { reviewer: agent },
        routines: [
          {
            id: 'review',
            prompt: 'Say in one sentence which pull request was opened.',
            target: { agent: 'reviewer' },
            triggers: [{ kind: 'github', secret, events: ['pull_request.opened'] }],
          },
        ],
      },
    });
    const manager = cog.experimental_triggers!;
    await manager.start();
    const app = express();
    await new CogitatorServer({
      app,
      cogitator: cog,
      triggers: manager,
      config: { enableSwagger: false, anonymous: 'allow' },
    }).init();
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const { port } = server.address() as AddressInfo;
    const body = JSON.stringify({
      action: 'opened',
      sender: { login: 'octocat' },
      pull_request: { title: 'Add the trigger manager', body: 'Routines for everyone' },
    });
    const deliver = (signature: string) =>
      fetch(`http://127.0.0.1:${port}/cogitator/triggers/review.github/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'delivery-1',
          'x-hub-signature-256': signature,
        },
        body,
      });
    expect((await deliver('sha256=00')).status).toBe(401);
    const signed = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    const accepted = await deliver(signed);
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({ status: 'started', routineId: 'review' });
    expect(await (await deliver(signed)).json()).toMatchObject({ status: 'duplicate' });
    await manager.idle();
    const inbox = await fetch(`http://127.0.0.1:${port}/cogitator/inbox`);
    const { items } = (await inbox.json()) as { items: { kind: string; source: string }[] };
    expect(items).toEqual([expect.objectContaining({ kind: 'result', source: 'github' })]);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.messages.at(-1)!.content).toContain('Add the trigger manager');
  }, 90_000);

  it('a routine added with the CLI runs in a runtime polling the same folder, its result read back with the CLI', async () => {
    const dir = tempDir();
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, [CLI, ...args, '--dir', dir, '--json'], { encoding: 'utf-8' });
    const added = cli(
      'schedule',
      'add',
      'nightly',
      '--cron',
      '0 3 * * *',
      '--agent',
      'assistant',
      '--prompt',
      'Say "done".'
    );
    expect(added.status, added.stderr).toBe(0);
    const agent = agentNamed('assistant');
    const cog = runtime({
      experimental_triggers: {
        ...experimental_fileTriggerStores(dir),
        agents: { assistant: agent },
        pollInterval: 200,
      },
    });
    const manager = cog.experimental_triggers!;
    await manager.start();
    expect(cli('schedule', 'run', 'nightly').status).toBe(0);
    await vi.waitFor(async () => expect(await manager.inbox.list()).toHaveLength(1), {
      timeout: 60_000,
      interval: 100,
    });
    await manager.idle();
    const inbox = cli('inbox');
    expect(inbox.status).toBe(0);
    const { items } = JSON.parse(inbox.stdout) as { items: { routineId: string; kind: string }[] };
    expect(items).toEqual([expect.objectContaining({ routineId: 'nightly', kind: 'result' })]);
  }, 90_000);
});
