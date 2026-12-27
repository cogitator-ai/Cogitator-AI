import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach } from 'vitest';
import { BridgeClient, bridgePaths } from '@cogitator-ai/bridge';
import { installFakeHarnesses, type FakeHarnesses } from '@cogitator-ai/bridge/testing';

export const CLI = fileURLToPath(new URL('../../../../cli/dist/index.js', import.meta.url));
export const posix = process.platform !== 'win32';

/** A line a stand-in session reads as a call of a bridge tool */
export function callTool(name: string, args: Record<string, unknown> = {}): string {
  return `tool: bridge.${name} ${JSON.stringify(args)}`;
}

export async function until<T>(
  read: () => Promise<T | undefined | false> | T | undefined | false,
  what: string,
  detail: () => string = () => ''
): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}. ${detail()}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function scratch(prefix: string): string {
  const base = posix && existsSync('/tmp') ? '/tmp' : tmpdir();
  return realpathSync(mkdtempSync(join(base, prefix)));
}

export interface Dispatcher {
  output: () => string;
  /** Ends the process with `signal` and resolves with its exit code */
  stop: (signal?: NodeJS.Signals) => Promise<number | null>;
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** One bridge of its own: the built command line, stand-in harnesses, a project and a home */
class BridgeRig {
  fakes!: FakeHarnesses;
  /** The folder of the bridge */
  dir!: string;
  project!: string;
  private personHome!: string;
  private readonly children = new Set<ChildProcess>();
  private readonly clients: BridgeClient[] = [];
  private watcher?: BridgeClient;

  setUp(): void {
    this.dir = scratch('cb-e2e-');
    this.project = scratch('cb-proj-');
    this.personHome = scratch('cb-home-');
    this.fakes = installFakeHarnesses({ env: { COGITATOR_BRIDGE_HOME: this.dir } });
  }

  async tearDown(): Promise<void> {
    await Promise.all(
      this.clients.splice(0).map((client) => client.close().catch(() => undefined))
    );
    for (const child of this.children) await this.end(child, 'SIGTERM');
    await this.fakes.cleanup();
    for (const folder of [this.dir, this.project, this.personHome]) {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** The environment of a person at a terminal: it names no session, unless `extra` does */
  env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const {
      CLAUDE_CODE_SESSION_ID: _claude,
      CODEX_THREAD_ID: _codex,
      COGITATOR_BRIDGE_AGENT: _agent,
      ...rest
    } = this.fakes.env({
      ...process.env,
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      COGITATOR_BRIDGE_HOME: this.dir,
      HOME: this.personHome,
    });
    return { ...rest, ...extra };
  }

  /** A process of `cogitator bridge`, ended with the test */
  spawn(args: string[], env: NodeJS.ProcessEnv = this.env()) {
    const child = spawn(process.execPath, [CLI, 'bridge', ...args], {
      env,
      cwd: this.project,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.children.add(child);
    child.once('exit', () => this.children.delete(child));
    return child;
  }

  private async end(child: ChildProcess, signal: NodeJS.Signals): Promise<number | null> {
    if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill(signal);
    return exited;
  }

  /** `cogitator bridge serve`, resolved once it listens */
  async serve(args: string[] = [], env: NodeJS.ProcessEnv = this.env()): Promise<Dispatcher> {
    const child = this.spawn(['serve', ...args], env);
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    await until(
      () => output.includes('Bridge dispatcher running'),
      'the dispatcher to start',
      () => output
    );
    return { output: () => output, stop: (signal = 'SIGTERM') => this.end(child, signal) };
  }

  /** The command line as a person runs it, or the session `session` names in the environment */
  run(args: string[], session: NodeJS.ProcessEnv = {}, cwd: string = this.project): CommandResult {
    const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, 'bridge', ...args], {
      env: this.env(session),
      cwd,
      encoding: 'utf-8',
      timeout: 60_000,
      killSignal: 'SIGKILL',
    });
    return { status, stdout, stderr };
  }

  /** The command line as the Codex thread that hands the jobs over runs it */
  conductor(args: string[]): CommandResult {
    return this.run(args, { CODEX_THREAD_ID: 'thread-conductor' });
  }

  /** A client that only looks, the same one while the dispatcher it is connected to runs */
  async watch(): Promise<BridgeClient> {
    if (!this.watcher || this.watcher.closed) this.watcher = await this.connect();
    return this.watcher;
  }

  async connect(
    caller?: { harness: string; sessionId: string },
    dir: string = this.dir
  ): Promise<BridgeClient> {
    const client = await BridgeClient.connect({
      socketPath: bridgePaths({ home: dir }).socket,
      ...(caller && { caller: { ...caller, cwd: this.project, project: this.project } }),
    });
    this.clients.push(client);
    return client;
  }

  git(...args: string[]): string {
    const result = spawnSync('git', args, { cwd: this.project, encoding: 'utf-8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trimEnd();
  }

  /** Makes the project a repository with one commit, whose bridge rules allow `test` commands */
  repository(): void {
    this.git('init', '-q', '-b', 'main');
    this.git('config', 'user.name', 'Test');
    this.git('config', 'user.email', 'test@example.com');
    writeFileSync(join(this.project, 'README.md'), 'demo\n');
    writeFileSync(join(this.project, '.gitignore'), '.cogitator\n');
    this.git('add', '-A');
    this.git('commit', '-q', '-m', 'init');
    mkdirSync(join(this.project, '.cogitator'), { recursive: true });
    writeFileSync(
      join(this.project, '.cogitator', 'settings.json'),
      JSON.stringify({ permissions: { allow: ['Bash(test:*)'] } })
    );
    this.fakes.trustFolder(this.project);
  }
}

/** A bridge for every test of the file, taken down after it */
export function useBridgeRig(): BridgeRig {
  const rig = new BridgeRig();
  beforeEach(() => rig.setUp());
  afterEach(() => rig.tearDown());
  return rig;
}
