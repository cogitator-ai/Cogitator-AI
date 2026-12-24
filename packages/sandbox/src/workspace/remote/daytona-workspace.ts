import { randomUUID } from 'node:crypto';
import { WorkspaceError } from '@cogitator-ai/types';
import type {
  RemoteProcess,
  RemoteRunOptions,
  RemoteRunResult,
  RemoteShellConnection,
  RemoteShellDriver,
  RemoteSpawnOptions,
} from './driver';
import { trimTrailingSlashes } from '../exec-stream';
import {
  commandError,
  delay,
  fileError,
  sdkError,
  setting,
  unreachable,
  type RemoteSandboxDisposal,
} from './provider';
import { RemoteShellWorkspace, type RemoteWorkspaceOptions } from './remote-shell-workspace';
import { isEnvName, shellCommand, shellQuote } from './shell-quote';

const PROVIDER = 'Daytona';
const EXIT_CODE_POLLS = 20;
/** The addresses of Daytona's own cloud, the only one `@daytona/sdk` 2 connects to. */
const CLOUD_API_URLS = ['https://app.daytona.io/api', 'https://api.daytona.com'];

export interface DaytonaWorkspaceOptions extends RemoteWorkspaceOptions {
  /** API key (default: `DAYTONA_API_KEY`) */
  apiKey?: string;
  /**
   * API URL (default: `DAYTONA_API_URL`, else Daytona's cloud). A server of your own needs
   * `@daytona/sdk` 0.x: 2.x connects only to Daytona's cloud, so the workspace refuses to start
   */
  apiUrl?: string;
  /** Region the sandbox runs in (default: `DAYTONA_TARGET`, else the organization's default) */
  target?: string;
  /** Use this existing sandbox (an id or a name) instead of creating one, starting it when stopped */
  sandbox?: string;
  /** Name of a created sandbox */
  name?: string;
  /** Image a created sandbox runs, e.g. `node:24-bookworm` (default: Daytona's default snapshot) */
  image?: string;
  /** Snapshot a created sandbox starts from, instead of `image` */
  snapshot?: string;
  /** CPU, memory (GiB) and disk (GiB) of a sandbox created from `image` */
  resources?: { cpu?: number; memory?: number; disk?: number };
  /** Environment variables of the sandbox itself */
  sandboxEnv?: Record<string, string>;
  /** Labels of a created sandbox */
  labels?: Record<string, string>;
  /** Minutes without activity before Daytona stops the sandbox, 0 for never (default: Daytona's 15) */
  autoStopInterval?: number;
  /** Seconds to wait for a created or started sandbox (default: 60) */
  startTimeout?: number;
  /**
   * What `dispose()` does with the sandbox: `destroy` deletes it, `stop` stops it, `keep`
   * leaves it running (default: `destroy` for a sandbox the workspace created, `keep` for one
   * given by `sandbox`)
   */
  onDispose?: RemoteSandboxDisposal;
}

interface DaytonaCreateParams {
  name?: string;
  target?: string;
  image?: string;
  snapshot?: string;
  envVars?: Record<string, string>;
  labels?: Record<string, string>;
  autoStopInterval?: number;
  resources?: { cpu?: number; memory?: number; disk?: number };
}

interface DaytonaProcess {
  createSession(sessionId: string): Promise<void>;
  executeSessionCommand(
    sessionId: string,
    req: { command: string; runAsync?: boolean; suppressInputEcho?: boolean },
    timeout?: number
  ): Promise<{ cmdId: string; exitCode?: number; stdout?: string; stderr?: string }>;
  getSessionCommandLogs(
    sessionId: string,
    commandId: string,
    onStdout: (chunk: string) => void,
    onStderr: (chunk: string) => void
  ): Promise<void>;
  getSessionCommand(sessionId: string, commandId: string): Promise<{ exitCode?: number }>;
  sendSessionCommandInput(sessionId: string, commandId: string, data: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
}

interface DaytonaSandbox {
  id: string;
  state?: string;
  fs: {
    uploadFile(file: Buffer, remotePath: string, timeout?: number): Promise<void>;
    downloadFile(remotePath: string, timeout?: number): Promise<Buffer>;
  };
  process: DaytonaProcess;
  getWorkDir(): Promise<string | undefined>;
  start(timeout?: number): Promise<void>;
  stop(timeout?: number): Promise<void>;
  delete(timeout?: number): Promise<void>;
}

interface DaytonaClient {
  create(params?: DaytonaCreateParams, options?: { timeout?: number }): Promise<DaytonaSandbox>;
  get(sandboxIdOrName: string): Promise<DaytonaSandbox>;
}

interface DaytonaErrors {
  DaytonaNotFoundError: abstract new (...args: never[]) => Error;
}

/** The part of `@daytona/sdk` 0.x the workspace uses. */
export interface DaytonaModuleV0 extends DaytonaErrors {
  Daytona: new (config?: { apiKey?: string; apiUrl?: string }) => DaytonaClient;
}

/** The part of `@daytona/sdk` 2.x the workspace uses: the 0.x client moved to `v0`. */
export interface DaytonaModuleV2 extends DaytonaErrors {
  Daytona: new (config?: { apiKey?: string }) => { readonly v0: DaytonaClient };
}

export type DaytonaModule = DaytonaModuleV0 | DaytonaModuleV2;

function hasNamespaces(sdk: DaytonaModule): sdk is DaytonaModuleV2 {
  return 'v0' in sdk.Daytona.prototype;
}

function isCloud(apiUrl: string): boolean {
  if (!URL.canParse(apiUrl)) return false;
  return CLOUD_API_URLS.includes(trimTrailingSlashes(new URL(apiUrl).href));
}

/** The client of the Daytona platform the workspace runs on, whichever SDK is installed. */
function daytonaClient(sdk: DaytonaModule, apiKey: string, apiUrl?: string): DaytonaClient {
  if (!hasNamespaces(sdk)) return new sdk.Daytona({ apiKey, ...(apiUrl && { apiUrl }) });
  if (apiUrl && !isCloud(apiUrl)) {
    throw new WorkspaceError(
      'UNAVAILABLE',
      "DaytonaWorkspace cannot use your API URL (apiUrl or DAYTONA_API_URL): @daytona/sdk 2 connects only to Daytona's cloud. Install @daytona/sdk@0 for a server of your own"
    );
  }
  return new sdk.Daytona({ apiKey }).v0;
}

async function loadDaytona(): Promise<DaytonaModule> {
  try {
    const sdk: DaytonaModule = await import('@daytona/sdk');
    return sdk;
  } catch (error) {
    throw sdkError('DaytonaWorkspace', '@daytona/sdk', error);
  }
}

/**
 * A workspace in a [Daytona](https://daytona.io) sandbox: created on first use (or reused by
 * id or name with `sandbox`) and deleted by `dispose()`. The root defaults to the sandbox's
 * working directory (`/home/daytona`). Needs the `@daytona/sdk` package and an API key
 * (`DAYTONA_API_KEY`, with `DAYTONA_TARGET` for another region). `@daytona/sdk` 0.x and 2.x both
 * work, 2.x through its `v0` client, and `DAYTONA_API_URL` for a server of your own needs 0.x.
 * Commands run in Daytona sessions, their environment passed in a file that the command removes
 * as it starts, so the values never show in the command line Daytona records. See
 * {@link RemoteShellWorkspace} for how files and commands behave.
 */
export class DaytonaWorkspace extends RemoteShellWorkspace {
  constructor(options: DaytonaWorkspaceOptions = {}) {
    if (options.image !== undefined && options.snapshot !== undefined) {
      throw new WorkspaceError(
        'UNSUPPORTED',
        'DaytonaWorkspace takes an image or a snapshot to create the sandbox from, not both'
      );
    }
    super({ ...options, driver: new DaytonaDriver(options) });
  }
}

class DaytonaDriver implements RemoteShellDriver {
  readonly provider = PROVIDER;
  readonly defaultRoot = '/home/daytona';

  constructor(private readonly options: DaytonaWorkspaceOptions) {}

  async connect(): Promise<RemoteShellConnection> {
    const sdk = await loadDaytona();
    const apiKey = setting(this.options.apiKey, 'DAYTONA_API_KEY');
    if (!apiKey) {
      throw new WorkspaceError(
        'UNAVAILABLE',
        'DaytonaWorkspace needs a Daytona API key: set DAYTONA_API_KEY or pass apiKey'
      );
    }
    const apiUrl = setting(this.options.apiUrl, 'DAYTONA_API_URL');
    const startTimeout = this.options.startTimeout ?? 60;
    try {
      const client = daytonaClient(sdk, apiKey, apiUrl);
      const existing = this.options.sandbox;
      let sandbox: DaytonaSandbox;
      if (existing) {
        sandbox = await client.get(existing);
        if (sandbox.state !== 'started') await sandbox.start(startTimeout);
      } else {
        sandbox = await client.create(this.createParams(), { timeout: startTimeout });
      }
      const home = await sandbox.getWorkDir().catch(() => undefined);
      const disposal = this.options.onDispose ?? (existing ? 'keep' : 'destroy');
      return new DaytonaConnection(sdk, sandbox, disposal, home);
    } catch (error) {
      throw unreachable(PROVIDER, error);
    }
  }

  private createParams(): DaytonaCreateParams {
    const o = this.options;
    const target = setting(o.target, 'DAYTONA_TARGET');
    return {
      ...(target && { target }),
      ...(o.name !== undefined && { name: o.name }),
      ...(o.image !== undefined && { image: o.image }),
      ...(o.image !== undefined && o.resources && { resources: o.resources }),
      ...(o.snapshot !== undefined && { snapshot: o.snapshot }),
      ...(o.sandboxEnv && { envVars: o.sandboxEnv }),
      ...(o.labels && { labels: o.labels }),
      ...(o.autoStopInterval !== undefined && { autoStopInterval: o.autoStopInterval }),
    };
  }
}

/**
 * A Daytona sandbox. Commands run in sessions: a session per started command (deleted when it
 * ends, unless it keeps background processes), and a small pool of sessions reused for the
 * workspace's own short scripts, which run synchronously. A session takes a single command line,
 * so the argv is joined with `shellCommand` and the directory and environment are quoted with
 * `shellQuote`: every word single-quoted, which leaves nothing for the shell to expand or split.
 */
class DaytonaConnection implements RemoteShellConnection {
  readonly sandboxId: string;
  private readonly idle: string[] = [];
  private readonly sessions = new Set<string>();
  private envDir?: Promise<string>;

  constructor(
    private readonly sdk: DaytonaModule,
    private readonly sandbox: DaytonaSandbox,
    private readonly disposal: RemoteSandboxDisposal,
    readonly home: string | undefined
  ) {
    this.sandboxId = sandbox.id;
  }

  async readFile(path: string): Promise<Uint8Array> {
    try {
      return await this.sandbox.fs.downloadFile(path);
    } catch (error) {
      throw fileError(PROVIDER, path, error, error instanceof this.sdk.DaytonaNotFoundError);
    }
  }

  async writeFile(path: string, content: Uint8Array): Promise<void> {
    try {
      await this.sandbox.fs.uploadFile(Buffer.from(content), path);
    } catch (error) {
      throw fileError(PROVIDER, path, error, false);
    }
  }

  async run(argv: readonly string[], options: RemoteRunOptions): Promise<RemoteRunResult> {
    const shell = this.sandbox.process;
    let session: string;
    try {
      session = this.idle.pop() ?? (await this.openSession());
    } catch (error) {
      throw commandError(PROVIDER, error);
    }
    try {
      const response = await shell.executeSessionCommand(
        session,
        { command: `cd ${shellQuote(options.cwd)} && ${shellCommand(argv)} </dev/null` },
        Math.ceil(options.timeout / 1000)
      );
      this.idle.push(session);
      return {
        exitCode: response.exitCode ?? 1,
        stdout: response.stdout ?? '',
        stderr: response.stderr ?? '',
      };
    } catch (error) {
      await this.closeSession(session);
      throw commandError(PROVIDER, error);
    }
  }

  async spawn(argv: readonly string[], options: RemoteSpawnOptions): Promise<RemoteProcess> {
    const shell = this.sandbox.process;
    let session: string;
    let commandId: string;
    try {
      session = await this.openSession();
    } catch (error) {
      throw commandError(PROVIDER, error);
    }
    let envFile: string | undefined;
    try {
      const { command, file } = await this.commandWithEnv(argv, options.cwd, options.env);
      envFile = file;
      const started = await shell.executeSessionCommand(session, {
        command,
        runAsync: true,
        suppressInputEcho: true,
      });
      commandId = started.cmdId;
      await shell.sendSessionCommandInput(session, commandId, options.stdin);
    } catch (error) {
      await this.closeSession(session);
      if (envFile) {
        await this.run(['rm', '-f', '--', envFile], { cwd: '/', timeout: 60_000 }).catch(
          () => undefined
        );
      }
      throw commandError(PROVIDER, error);
    }
    let detached = false;
    const logs = shell.getSessionCommandLogs(
      session,
      commandId,
      (chunk) => {
        if (!detached) options.onStdout(chunk);
      },
      (chunk) => {
        if (!detached) options.onStderr(chunk);
      }
    );
    const wait = async (): Promise<number> => {
      try {
        await logs;
        for (let poll = 0; poll < EXIT_CODE_POLLS; poll++) {
          const { exitCode } = await shell.getSessionCommand(session, commandId);
          if (exitCode !== undefined && exitCode !== null) return exitCode;
          await delay(Math.min(50 * 2 ** poll, 1_000));
        }
        throw new WorkspaceError('IO', 'Daytona did not report the exit code of the command');
      } catch (error) {
        throw commandError(PROVIDER, error);
      } finally {
        if (options.background === 'kill') await this.closeSession(session);
      }
    };
    const waiting = wait();
    waiting.catch(() => undefined);
    return {
      wait: () => waiting,
      kill: () => this.closeSession(session),
      detach: () => {
        detached = true;
      },
    };
  }

  /**
   * The line that runs `argv` in `cwd` with `env`, and the file it reads `env` from. The
   * variables go into a file of a private directory (mode 0700) that a subshell sources and
   * removes before anything else, so Daytona never records their values with the command and the
   * file is gone even when `cd` fails.
   */
  private async commandWithEnv(
    argv: readonly string[],
    cwd: string,
    env: Record<string, string>
  ): Promise<{ command: string; file?: string }> {
    const entries = Object.entries(env);
    if (entries.length === 0) {
      return { command: `cd ${shellQuote(cwd)} && ${shellCommand(argv)}` };
    }
    const lines = entries.map(([name, value]) => {
      if (!isEnvName(name)) {
        throw new WorkspaceError(
          'UNSUPPORTED',
          `${JSON.stringify(name)} is not a valid environment variable name`
        );
      }
      return `export ${name}=${shellQuote(value)}\n`;
    });
    const file = `${await this.privateDir()}/${randomUUID()}`;
    await this.writeFile(file, Buffer.from(lines.join(''), 'utf8'));
    const quoted = shellQuote(file);
    return {
      command: `( . ${quoted}; rm -f -- ${quoted}; cd ${shellQuote(cwd)} && exec ${shellCommand(argv)} )`,
      file,
    };
  }

  /** A directory of the temporary directory only the sandbox user can enter, made once. */
  private privateDir(): Promise<string> {
    this.envDir ??= this.run(
      ['sh', '-c', 'umask 077 && mktemp -d "${TMPDIR:-/tmp}/cogitator-env.XXXXXXXX"'],
      { cwd: '/', timeout: 60_000 }
    ).then(({ exitCode, stdout, stderr }) => {
      const dir = stdout.trim();
      if (exitCode !== 0 || !dir.startsWith('/')) {
        throw new WorkspaceError('IO', `Could not make a private directory: ${stderr.trim()}`);
      }
      return dir;
    });
    const made = this.envDir;
    return made.catch((error: unknown) => {
      if (this.envDir === made) this.envDir = undefined;
      throw error;
    });
  }

  async close(): Promise<void> {
    if (this.disposal === 'destroy') {
      await this.sandbox.delete().catch(() => undefined);
      return;
    }
    const dir = await this.envDir?.catch(() => undefined);
    if (dir) {
      await this.run(['rm', '-rf', '--', dir], { cwd: '/', timeout: 60_000 }).catch(
        () => undefined
      );
    }
    await Promise.all([...this.sessions].map((session) => this.closeSession(session)));
    if (this.disposal === 'stop') await this.sandbox.stop().catch(() => undefined);
  }

  private async openSession(): Promise<string> {
    const session = `cogitator-${randomUUID()}`;
    await this.sandbox.process.createSession(session);
    this.sessions.add(session);
    return session;
  }

  private async closeSession(session: string): Promise<void> {
    if (!this.sessions.delete(session)) return;
    const index = this.idle.indexOf(session);
    if (index !== -1) this.idle.splice(index, 1);
    await this.sandbox.process.deleteSession(session).catch(() => undefined);
  }
}
