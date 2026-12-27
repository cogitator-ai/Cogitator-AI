import { createInterface } from 'node:readline';
import { describe, expect, it } from 'vitest';
import { callTool, CLI, posix, until, useBridgeRig } from './rig';

const BRIDGE = `"${process.execPath}" "${CLI}" bridge`;

describe.skipIf(!posix)('the bridge tools', () => {
  const rig = useBridgeRig();

  /** A server of the command line over stdio, spoken to in JSON-RPC by hand: `bridge mcp` by default */
  function startServer(serverEnv: NodeJS.ProcessEnv, command: string[] = ['mcp']) {
    const child = rig.spawn([...command, '--home', rig.dir], serverEnv);
    const waiting = new Map<number, (message: Record<string, unknown>) => void>();
    const stray: string[] = [];
    createInterface({ input: child.stdout }).on('line', (line) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        stray.push(line);
        return;
      }
      const resolve = typeof message.id === 'number' ? waiting.get(message.id) : undefined;
      if (resolve) {
        waiting.delete(message.id as number);
        resolve(message);
      }
    });
    let nextId = 0;
    const request = (method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = (nextId += 1);
        const timer = setTimeout(() => reject(new Error(`No answer to ${method}`)), 30_000);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    return {
      child,
      stray,
      async initialize(clientName: string) {
        const hello = await request('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: clientName, version: '1.0.0' },
        });
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
        );
        return hello.result as { instructions?: string; serverInfo: { name: string } };
      },
      async tools(): Promise<string[]> {
        const listed = await request('tools/list', {});
        return (listed.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
      },
      async call(name: string, args: Record<string, unknown>, meta: Record<string, unknown> = {}) {
        const answered = await request('tools/call', { name, arguments: args, _meta: meta });
        const result = answered.result as {
          content: { type: string; text: string }[];
          isError?: boolean;
        };
        return {
          text: result.content.map((part) => part.text).join('\n'),
          isError: result.isError === true,
        };
      },
    };
  }

  it('acts for the thread Codex names in a call, with nothing of it in its environment', async () => {
    await rig.serve();
    const worker = await rig.connect({ harness: 'claude-code', sessionId: 'session-worker' });
    const server = startServer({ PATH: process.env.PATH, HOME: process.env.HOME });
    const hello = await server.initialize('codex-mcp-client');
    expect(hello.serverInfo.name).toBe('cogitator-bridge');
    expect(await server.tools()).toContain('delegate');
    const asThread = (thread: string) => ({
      threadId: thread,
      'x-codex-turn-metadata': { thread_id: thread, turn_id: 'turn-1' },
    });

    const handed = await server.call(
      'delegate',
      { to: worker.agent?.name, task: 'Review the diff' },
      asThread('thread-a')
    );
    expect(handed.isError, handed.text).toBe(false);
    expect(handed.text).toMatch(/^Job #1 is with claude@/);

    const other = await server.call('jobs', {}, asThread('thread-b'));
    expect(other.text).toBe('This session has no jobs in progress.');
    expect((await server.call('jobs', {}, asThread('thread-a'))).text).toContain('#1 ');

    const watcher = await rig.watch();
    const threads = await watcher.agents({ harness: 'codex' });
    expect(threads.map((agent) => agent.sessionId).sort()).toEqual(['thread-a', 'thread-b']);
    expect((await watcher.job(1)).from).toBe(
      threads.find((agent) => agent.sessionId === 'thread-a')?.name
    );

    const exited = new Promise((resolve) => server.child.once('exit', resolve));
    server.child.stdin.end();
    expect(await exited).toBe(0);
    expect(server.stray).toEqual([]);
  });

  it('reach the bridge for a thread the bridge starts in a sandbox, whatever Codex has set up', async () => {
    await rig.serve();
    const conductor = await rig.connect({ harness: 'conductor', sessionId: 'c-1' });

    const { job } = await conductor.createJob({
      to: 'codex',
      body: [
        'Write the tests',
        `run: ${BRIDGE} send --job 1 --kind report "From the command line"`,
        callTool('report', { job: 1, result: 'From the tool' }),
        'say: This is not the report',
      ].join('\n'),
    });

    const [report] = await until(async () => {
      const inbox = await conductor.inbox();
      return inbox.length > 0 ? inbox : undefined;
    }, 'the report of the thread');
    expect(report).toMatchObject({ kind: 'report', from: job.to, body: 'From the tool' });
    const [worker] = await conductor.agents({ harness: 'codex' });
    const turn = await rig.fakes.waitForTurn('codex', worker.sessionId, () => true);
    expect(turn.ran[0].stderr).toContain('EPERM');
    expect(turn.input).toContain('Report on job #1 with the report tool of the bridge');
    expect((await rig.fakes.run('codex', ['mcp', 'get', 'bridge'])).code).toBe(1);
  });

  it('as bridge offer gives an MCP client the agents as tools: a call is a job, the report its answer', async () => {
    await rig.serve();
    const server = startServer(rig.env(), [
      'offer',
      'codex',
      '--project',
      rig.project,
      '--type',
      'docs',
    ]);

    const hello = await server.initialize('some-mcp-client');
    expect(hello.serverInfo.name).toBe('cogitator-bridge-agents');
    expect(hello.instructions).toContain('Each tool is a coding agent');
    expect(await server.tools()).toEqual(['codex']);

    const called = await server.call('codex', { task: 'Greet the reader\nsay: Hello from Codex' });
    expect(called.isError).toBe(false);
    expect(JSON.parse(called.text)).toMatchObject({
      status: 'completed',
      output: 'Hello from Codex',
    });

    const watcher = await rig.watch();
    const [job] = await watcher.jobs({ states: ['completed'] });
    expect(job).toMatchObject({
      from: expect.stringMatching(/^outside@/),
      to: expect.stringMatching(/^codex/),
      type: 'docs',
      cwd: rig.project,
    });
    expect(server.stray).toEqual([]);
  });
});
