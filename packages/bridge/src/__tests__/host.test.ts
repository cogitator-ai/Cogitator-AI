import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { BridgeClient } from '../client';
import { BridgeError } from '../errors';
import { hostBridge, type BridgeHost } from '../host';
import { bridgePaths } from '../paths';
import { BRIDGE_PROTOCOL_VERSION } from '../protocol';
import { SqliteBridgeStore } from '../store/sqlite';
import type { CallerIdentity, JournalEntry } from '../types';
import { FakeAdapter } from './bridge-kit';
import { socketDir } from './helpers';

const posix = process.platform !== 'win32';

let home: string;
let removeHome: () => void;
const hosts: BridgeHost[] = [];
const clients: BridgeClient[] = [];
const errors: Error[] = [];

async function startHost(options: Parameters<typeof hostBridge>[0] = {}): Promise<BridgeHost> {
  const host = await hostBridge({
    home,
    tickMs: 25,
    onError: (error) => errors.push(error),
    ...options,
  });
  hosts.push(host);
  return host;
}

const claudeCaller: CallerIdentity = {
  harness: 'claude-code',
  sessionId: 'session-claude',
  cwd: '/work/demo',
  project: '/work/demo',
};
const codexCaller: CallerIdentity = {
  harness: 'codex',
  sessionId: 'thread-codex',
  cwd: '/work/demo',
  project: '/work/demo',
};

async function clientFor(caller?: CallerIdentity): Promise<BridgeClient> {
  const client = await BridgeClient.connect({
    socketPath: bridgePaths({ home }).socket,
    ...(caller && { caller }),
    timeoutMs: 5_000,
  });
  clients.push(client);
  return client;
}

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  ({ dir: home, remove: removeHome } = socketDir());
  errors.length = 0;
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  removeHome();
});

describe('hostBridge', () => {
  it('serves two sessions a job from hand-over to report over the socket', async () => {
    const host = await startHost();
    const claude = await clientFor(claudeCaller);
    const codex = await clientFor(codexCaller);

    expect(claude.agent?.name).toBe('claude@demo');
    expect(claude.dispatcher).toMatchObject({
      pid: process.pid,
      protocol: BRIDGE_PROTOCOL_VERSION,
      socket: host.paths.socket,
      database: host.paths.database,
    });

    const { job } = await claude.createJob({ to: 'codex', body: 'Write the tests' });
    const [task] = await codex.inbox();
    expect(task.text).toContain('task from claude@demo to codex@demo');
    await codex.send({ job: job.number, kind: 'question', body: 'Mock Redis?' });
    expect((await claude.inbox())[0].body).toBe('Mock Redis?');
    await claude.send({ job: job.number, kind: 'answer', body: 'Yes' });
    await codex.send({ job: job.number, kind: 'report', body: 'Done' });

    expect(await claude.job(job.number)).toMatchObject({ state: 'completed', lettersUsed: 4 });
    expect((await claude.jobs({ states: ['completed'] })).map((found) => found.number)).toEqual([
      1,
    ]);
    expect((await claude.agents({ harness: 'codex' })).map((agent) => agent.name)).toEqual([
      'codex@demo',
    ]);
    expect((await claude.letters({ job: 1, kinds: ['report'] }))[0].outcome).toBe('completed');
    expect(await claude.status()).toMatchObject({
      agents: 2,
      activeJobs: 0,
      queuedLetters: 2,
      dispatcher: { pid: process.pid },
    });
    expect(errors).toEqual([]);
  });

  it.runIf(posix)(
    'keeps the socket and the database to the owner in a folder others can enter',
    async () => {
      chmodSync(home, 0o755);
      const umask = process.umask();
      const host = await startHost();
      const client = await clientFor(claudeCaller);
      await client.status();

      for (const file of [host.paths.socket, host.paths.database, `${host.paths.database}-wal`]) {
        expect(statSync(file).mode & 0o777, file).toBe(0o600);
      }
      expect(process.umask()).toBe(umask);
    }
  );

  it('refuses a second dispatcher while the first runs, naming it', async () => {
    await startHost();

    const second = await hostBridge({ home }).catch((error: unknown) => error);

    expect(second).toBeInstanceOf(BridgeError);
    expect(second).toMatchObject({
      code: 'already_running',
      data: { holder: { pid: process.pid } },
    });
    expect((second as BridgeError).message).toContain(`pid ${process.pid}`);
    const client = await clientFor();
    expect((await client.status()).dispatcher.pid).toBe(process.pid);
  });

  it('gives the store back when the dispatcher cannot be built', async () => {
    await expect(hostBridge({ home, limits: { maxDepth: 0 } })).rejects.toMatchObject({
      code: 'invalid_input',
    });

    const host = await startHost();
    expect(host.info.pid).toBe(process.pid);
  });

  it.runIf(posix)('gives the store back when it cannot listen on its socket', async () => {
    const { socket } = bridgePaths({ home });
    mkdirSync(join(socket, 'in the way'), { recursive: true });
    await expect(hostBridge({ home })).rejects.toThrow();
    rmSync(socket, { recursive: true });

    const host = await startHost();
    expect(host.info.pid).toBe(process.pid);
  });

  it('lets the next dispatcher in after it closed, with everything still there', async () => {
    const first = await startHost();
    const claude = await clientFor(claudeCaller);
    await clientFor(codexCaller);
    await claude.createJob({ to: 'codex', body: 'Write the tests' });
    await first.close();
    expect(await first.stopped).toBe('closed');
    if (posix) expect(existsSync(first.paths.socket)).toBe(false);
    await until(() => claude.closed, 'the client to notice');

    await startHost();
    const codex = await clientFor(codexCaller);

    expect(codex.agent?.name).toBe('codex@demo');
    expect(await codex.inbox()).toMatchObject([{ kind: 'task', body: 'Write the tests' }]);
    expect((await codex.job(1)).state).toBe('working');
  });

  it('delivers what waited in the queue once a dispatcher with an adapter starts', async () => {
    const first = await startHost();
    const claude = await clientFor(claudeCaller);
    await clientFor(codexCaller);
    await claude.createJob({ to: 'codex', body: 'Write the tests' });
    await first.close();

    const adapter = new FakeAdapter();
    await startHost({ adapters: [adapter] });
    await (await clientFor(codexCaller)).status();

    await until(() => adapter.delivered.length === 1, 'the queued letter to be delivered');
    expect(adapter.delivered[0].letter.body).toBe('Write the tests');
  });

  it('takes over from a dispatcher whose process is gone', async () => {
    const paths = bridgePaths({ home });
    const store = await SqliteBridgeStore.open(paths.database);
    store.acquireLease(
      { pid: 2_147_483_646, nonce: 'dead', socket: paths.socket, version: '0' },
      { now: Date.now(), ttlMs: 60_000, isAlive: () => true }
    );
    store.close();
    writeFileSync(paths.socket, 'left behind');

    const host = await startHost();

    expect(host.info.pid).toBe(process.pid);
    expect((await (await clientFor()).status()).dispatcher.pid).toBe(process.pid);
  });

  it('stops when another dispatcher took the store over, and writes nothing more', async () => {
    const host = await startHost({ tickMs: 10_000 });
    const claude = await clientFor(claudeCaller);
    await clientFor(codexCaller);
    const store = await SqliteBridgeStore.open(host.paths.database);
    store.acquireLease(
      { pid: process.pid, nonce: 'usurper', socket: host.paths.socket, version: '0' },
      { now: Date.now(), ttlMs: 60_000, isAlive: () => false }
    );

    await expect(claude.createJob({ to: 'codex', body: 'Write the tests' })).rejects.toMatchObject({
      code: 'not_running',
    });

    expect(await host.stopped).toBe('lost');
    expect(store.jobTasks()).toEqual([]);
    expect(store.readLease()?.nonce).toBe('usurper');
    if (posix) expect(existsSync(host.paths.socket)).toBe(true);
    store.close();
  });

  it('notices on its next tick that it was replaced', async () => {
    const host = await startHost({ tickMs: 15 });
    const store = await SqliteBridgeStore.open(host.paths.database);
    store.acquireLease(
      { pid: process.pid, nonce: 'usurper', socket: host.paths.socket, version: '0' },
      { now: Date.now(), ttlMs: 60_000, isAlive: () => false }
    );

    expect(await host.stopped).toBe('lost');
    expect(errors.map((error) => error.message)).toContain(
      'Another bridge dispatcher took over, this one stops'
    );
    store.close();
  });

  it('stops when its store cannot be written to any more', async () => {
    const host = await startHost({ tickMs: 15 });
    const client = await clientFor(claudeCaller);
    const database = new Database(host.paths.database);
    database.exec('DROP TABLE meta');
    database.close();

    expect(await host.stopped).toBe('failed');
    await until(() => client.closed, 'the client to notice');
    expect(errors.map((error) => error.message)).toContain('no such table: meta');
  });

  it('drops a connection that stopped reading, and serves the others', async () => {
    const host = await startHost();
    const claude = await clientFor(claudeCaller);
    await clientFor(codexCaller);
    await claude.createJob({ to: 'codex', body: 'Carrier' });
    for (let index = 0; index < 11; index += 1) {
      await claude.send({ job: 1, kind: 'note', body: `${index} ${'x'.repeat(190_000)}` });
    }
    const deaf = connect(host.paths.socket);
    deaf.pause();
    for (let id = 1; id <= 14; id += 1) {
      deaf.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'letters/list' })}\n`);
    }

    await until(() => errors.length > 0, 'the connection to be dropped');
    expect(errors.map((error) => error.message)).toEqual([
      'A bridge connection stopped reading and was dropped',
    ]);
    expect((await claude.job(1)).lettersUsed).toBe(12);
    deaf.destroy();
  });

  it('fails jobs past their time on its own clock', async () => {
    await startHost({ tickMs: 10 });
    const claude = await clientFor(claudeCaller);
    await clientFor(codexCaller);
    await claude.createJob({ to: 'codex', body: 'Write the tests', budget: { durationMs: 30 } });

    await until(async () => (await claude.job(1)).state === 'failed', 'the job to run out of time');
    expect((await claude.job(1)).reason).toMatch(/ran longer than its/);
  });
});

describe('BridgeClient', () => {
  it('says so when no dispatcher runs', async () => {
    await expect(clientFor()).rejects.toMatchObject({ code: 'not_running' });
    await expect(clientFor()).rejects.toThrow(/cogitator bridge serve/);
  });

  it('reads without a session, and cannot act as an agent', async () => {
    await startHost();
    const reader = await clientFor();

    expect(reader.agent).toBeUndefined();
    expect(await reader.jobs()).toEqual([]);
    await expect(reader.createJob({ to: 'codex', body: 'x' })).rejects.toMatchObject({
      code: 'not_registered',
    });
    await expect(reader.inbox()).rejects.toMatchObject({ code: 'not_registered' });
  });

  it('gets the refusals of the bridge as BridgeError, with their code and data', async () => {
    await startHost();
    const claude = await clientFor(claudeCaller);

    const error = await claude
      .createJob({ to: 'codex', body: 'x' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BridgeError);
    expect(error).toMatchObject({ code: 'no_session', data: { harness: 'codex', sessions: [] } });
    await expect(claude.job(7)).rejects.toMatchObject({ code: 'unknown_job', data: { job: 7 } });
    await expect(claude.acknowledge('nope')).rejects.toMatchObject({ code: 'unknown_letter' });
    await expect(claude.cancel(7)).rejects.toMatchObject({ code: 'unknown_job' });
  });

  it('hears the journal as it grows, of one job or of all', async () => {
    await startHost();
    const claude = await clientFor(claudeCaller);
    const codex = await clientFor(codexCaller);
    const watcher = await clientFor();
    const all: JournalEntry[] = [];
    const second: JournalEntry[] = [];
    const secondWatcher = await clientFor();
    const stopAll = await watcher.subscribe((entry) => all.push(entry));
    await secondWatcher.subscribe((entry) => second.push(entry), { job: 2 });

    await claude.createJob({ to: 'codex', body: 'First' });
    await claude.createJob({ to: 'codex', body: 'Second' });
    await codex.inbox();
    await until(() => all.length >= 8 && second.length >= 4, 'the journal entries to arrive');

    expect(all.map((entry) => entry.type).slice(0, 4)).toEqual([
      'job.created',
      'letter.queued',
      'job.created',
      'letter.queued',
    ]);
    expect(new Set(second.map((entry) => entry.job))).toEqual(new Set([2]));
    expect(all.map((entry) => entry.seq)).toEqual(
      (await watcher.readJournal()).slice(-all.length).map((entry) => entry.seq)
    );

    await stopAll();
    const heard = all.length;
    await codex.send({ job: 1, kind: 'report', body: 'Done' });
    await until(async () => (await watcher.job(1)).state === 'completed', 'the report');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(all.length).toBe(heard);
  });

  it('gives each listener the job it asked for', async () => {
    await startHost();
    const claude = await clientFor(claudeCaller);
    await clientFor(codexCaller);
    const watcher = await clientFor();
    const first: JournalEntry[] = [];
    const second: JournalEntry[] = [];
    const stopFirst = await watcher.subscribe((entry) => first.push(entry), { job: 1 });
    await watcher.subscribe((entry) => second.push(entry), { job: 2 });

    await claude.createJob({ to: 'codex', body: 'First' });
    await claude.createJob({ to: 'codex', body: 'Second' });
    await until(() => first.length >= 2 && second.length >= 2, 'both listeners to hear their job');

    expect(new Set(first.map((entry) => entry.job))).toEqual(new Set([1]));
    expect(new Set(second.map((entry) => entry.job))).toEqual(new Set([2]));

    await stopFirst();
    const heard = first.length;
    await claude.cancel(1);
    await claude.cancel(2);
    await until(() => second.some((entry) => entry.data?.to === 'canceled'), 'the second cancel');
    expect(first.length).toBe(heard);
  });

  it('keeps a listener added while another one is being removed', async () => {
    await startHost();
    const claude = await clientFor(claudeCaller);
    await clientFor(codexCaller);
    const watcher = await clientFor();
    const heard: JournalEntry[] = [];
    const stopFirst = await watcher.subscribe(() => undefined);

    const stopping = stopFirst();
    await watcher.subscribe((entry) => heard.push(entry));
    await stopping;

    await claude.createJob({ to: 'codex', body: 'Write the tests' });
    await until(() => heard.length >= 2, 'the second listener to hear the job');
  });

  it('pages through an inbox too large for one answer without losing a letter', async () => {
    await startHost();
    const claude = await clientFor(claudeCaller);
    const codex = await clientFor(codexCaller);
    await claude.createJob({ to: 'codex', body: 'Carrier' });
    for (let index = 0; index < 46; index += 1) {
      await claude.send({ job: 1, kind: 'note', body: `${index} ${'x'.repeat(190_000)}` });
    }

    const seen = new Set<string>();
    for (;;) {
      const batch = await codex.inbox({ limit: 100 });
      if (batch.length === 0) break;
      for (const letter of batch) seen.add(letter.id);
    }

    expect(seen.size).toBe(47);
    expect(await codex.letters({ to: codex.agent!.name, states: ['queued', 'delivered'] })).toEqual(
      []
    );
  }, 30_000);

  it('handles a call written right behind the hello as the agent it named', async () => {
    const host = await startHost();
    const lines = await new Promise<string[]>((resolve, reject) => {
      const socket = connect(host.paths.socket);
      let buffer = '';
      socket.once('error', reject);
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf-8');
        const got = buffer.split('\n').filter(Boolean);
        if (got.length === 2) {
          resolve(got);
          socket.destroy();
        }
      });
      socket.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'bridge/hello', params: { caller: claudeCaller } })}\n` +
          `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'letters/inbox', params: {} })}\n`
      );
    });

    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
      { id: 1, result: { agent: { name: 'claude@demo' } } },
      { id: 2, result: [] },
    ]);
  });

  it('rejects the calls still waiting when the dispatcher goes away', async () => {
    const host = await startHost();
    const claude = await clientFor(claudeCaller);

    const waiting = claude.status().catch((error: unknown) => error);
    await host.close();

    await until(() => claude.closed, 'the client to notice');
    await waiting;
    await expect(claude.status()).rejects.toMatchObject({ code: 'not_running' });
  });

  it('is refused by a dispatcher that speaks an older protocol', async () => {
    const host = await startHost();
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(host.paths.socket);
      socket.once('error', reject);
      socket.once('data', (chunk) => {
        resolve(chunk.toString('utf-8'));
        socket.destroy();
      });
      socket.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'bridge/hello', params: { protocol: BRIDGE_PROTOCOL_VERSION + 1 } })}\n`
      );
    });

    expect(JSON.parse(answer)).toMatchObject({
      id: 1,
      error: { code: -32001, data: { code: 'invalid_input' } },
    });
  });

  it('takes a permission request to the person and back, and no agent answers for them', async () => {
    const asked: string[] = [];
    await startHost({
      rights: () => 'ask',
      person: {
        ask: ({ letter }) => void asked.push(letter.id),
        settle: () => undefined,
      },
    });
    const claude = await clientFor(claudeCaller);
    const codex = await clientFor(codexCaller);
    const person = await clientFor();
    const { job } = await claude.createJob({ to: 'codex', body: 'Ship the fix' });
    await codex.inbox();

    const { letter } = await codex.send({
      job: job.number,
      kind: 'permission',
      body: 'Run `git push origin main`',
      ask: { tool: 'Bash', access: 'command', command: 'git push origin main' },
    });
    const waiting = codex.verdict({ letter: letter.id, timeoutMs: 5_000 });
    await until(() => asked.length === 1, 'the person to be asked');

    expect((await person.forPerson()).map((found) => found.letter.id)).toEqual([letter.id]);
    await expect(claude.personAnswer({ letter: letter.id, verdict: 'allow' })).rejects.toThrow(
      /claude@demo is a session of an agent, and only the person answers for the person/
    );
    await person.personAnswer({ letter: letter.id, verdict: 'allow', body: 'Go ahead' });

    expect(await waiting).toEqual({
      state: 'decided',
      verdict: 'allow',
      reason: 'Go ahead',
      by: 'person',
    });
    expect(await person.forPerson()).toEqual([]);
  });

  it('lets the person take the limit of a harness back, and no agent', async () => {
    await startHost();
    const claude = await clientFor(claudeCaller);
    const codex = await clientFor(codexCaller);
    const person = await clientFor();
    await codex.limited({ detail: "You've hit your usage limit." });

    for (const agent of [claude, codex]) {
      await expect(agent.unlimit('codex')).rejects.toMatchObject({ code: 'not_a_party' });
    }
    expect((await person.status()).limited).toMatchObject([{ harness: 'codex' }]);
    expect(await person.unlimit('codex')).toBe(true);
    expect((await person.status()).limited).toEqual([]);
  });

  it('passes a question on to the person when its recipient says so', async () => {
    const asked: string[] = [];
    await startHost({
      person: { ask: ({ letter }) => void asked.push(letter.body), settle: () => undefined },
    });
    const claude = await clientFor(claudeCaller);
    const codex = await clientFor(codexCaller);
    const { job } = await claude.createJob({ to: 'codex', body: 'Ship the fix' });
    const { letter } = await codex.send({ job: job.number, kind: 'question', body: 'Which one?' });

    expect((await claude.escalate({ job: job.number })).needsPerson).toBe(true);
    expect(letter.to).toBe('claude@demo');
    await until(() => asked.length === 1, 'the person to be asked');
    await (await clientFor()).personAnswer({ letter: letter.id, body: 'The second' });

    expect(asked).toEqual(['Which one?']);
    expect((await codex.inbox()).map((got) => [got.from, got.body])).toEqual([
      ['person', 'The second'],
    ]);
  });

  it('does not let a connection say that the result of a job holds', async () => {
    const host = await startHost();
    const claude = await clientFor(claudeCaller);
    const codex = await clientFor(codexCaller);
    await claude.createJob({ to: 'codex', body: 'Write the tests' });
    await codex.send({ job: 1, kind: 'report', body: 'Done' });
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(host.paths.socket);
      socket.once('error', reject);
      socket.once('data', (chunk) => {
        resolve(chunk.toString('utf-8'));
        socket.destroy();
      });
      socket.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'jobs/verify', params: { job: 1, verified: true } })}\n`
      );
    });

    expect(JSON.parse(answer)).toMatchObject({ id: 1, error: { code: -32601 } });
    expect((await claude.job(1)).verification).toBeUndefined();
    expect(
      (await host.dispatcher.recordVerification(1, { verified: true })).verification?.verified
    ).toBe(true);
    expect((await claude.job(1)).verification?.verified).toBe(true);
  });

  it('answers a line that is not JSON and a method it does not have, and keeps the connection', async () => {
    const host = await startHost();
    const lines = await new Promise<string[]>((resolve, reject) => {
      const socket = connect(host.paths.socket);
      let buffer = '';
      socket.once('error', reject);
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf-8');
        const got = buffer.split('\n').filter(Boolean);
        if (got.length === 3) {
          resolve(got);
          socket.destroy();
        }
      });
      socket.write('this is not json\n');
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'nope/nothing' })}\n`);
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'bridge/status' })}\n`);
    });
    const byId = new Map(
      lines
        .map((line) => JSON.parse(line) as { id: number | null })
        .map((message) => [message.id, message])
    );

    expect(byId.get(null)).toMatchObject({ error: { code: -32700 } });
    expect(byId.get(2)).toMatchObject({ error: { code: -32601 } });
    expect(byId.get(3)).toMatchObject({ result: { dispatcher: { pid: process.pid } } });
  });
});
