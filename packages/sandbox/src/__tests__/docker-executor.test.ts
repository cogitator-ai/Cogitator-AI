import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxConfig, SandboxExecutionRequest } from '@cogitator-ai/types';
import { DockerSandboxExecutor } from '../executors/docker';

/** The attach stream of an exec, driven by what the command does once it is started */
class FakeStream {
  private readonly listeners: Record<string, ((value?: unknown) => void)[]> = {};
  readonly written: string[] = [];
  ended = false;

  on(event: string, listener: (value?: unknown) => void): this {
    (this.listeners[event] ??= []).push(listener);
    return this;
  }
  write(data: string): boolean {
    this.written.push(data);
    return true;
  }
  end(): void {
    this.ended = true;
  }
  emit(event: string, value?: unknown): void {
    for (const listener of this.listeners[event] ?? []) listener(value);
  }
  output(type: 1 | 2, text: string): void {
    const payload = Buffer.from(text);
    const header = Buffer.alloc(8);
    header[0] = type;
    header.writeUInt32BE(payload.length, 4);
    this.emit('data', Buffer.concat([header, payload]));
  }
}

const docker = {
  ping: vi.fn(),
  createContainer: vi.fn(),
  getImage: () => ({ inspect: async () => ({}) }),
  pull: vi.fn(),
  modem: { followProgress: vi.fn() },
};
vi.mock('dockerode', () => ({
  default: function MockDockerode() {
    return docker;
  },
}));

let containers = 0;

function container(run: (stream: FakeStream) => void, exitCode: number | null = 0) {
  const stream = new FakeStream();
  return {
    id: `container-${++containers}`,
    stream,
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    exec: vi.fn(async (_options: object) => ({
      start: async () => {
        setTimeout(() => run(stream), 0);
        return stream;
      },
      inspect: async () => ({ ExitCode: exitCode }),
    })),
  };
}

const finish = (stream: FakeStream) => stream.emit('end');

describe('DockerSandboxExecutor', () => {
  let executor: DockerSandboxExecutor;
  const config: SandboxConfig = { type: 'docker', image: 'alpine:3.19' };

  beforeEach(async () => {
    vi.clearAllMocks();
    docker.ping.mockResolvedValue('OK');
    docker.createContainer.mockImplementation(async () => container(finish));
    executor = new DockerSandboxExecutor({ pool: { reuseContainers: true } });
    await executor.connect();
  });
  afterEach(async () => {
    await executor.disconnect();
  });

  async function execute(
    box: ReturnType<typeof container>,
    request: Partial<SandboxExecutionRequest> = {},
    overrides: Partial<SandboxConfig> = {}
  ) {
    docker.createContainer.mockResolvedValueOnce(box);
    return executor.execute({ command: ['run'], ...request }, { ...config, ...overrides });
  }

  describe('connection', () => {
    it('reports why Docker cannot be reached and runs nothing', async () => {
      docker.ping.mockRejectedValue(new Error('Docker not running'));
      const offline = new DockerSandboxExecutor();
      expect(await offline.connect()).toEqual({
        success: false,
        error: 'Failed to connect to Docker: Docker not running',
      });
      expect(await offline.isAvailable()).toBe(false);
      expect(await offline.execute({ command: ['echo'] }, config)).toEqual({
        success: false,
        error: 'Docker executor not connected',
      });
    });

    it('is available as long as the daemon answers', async () => {
      expect(await executor.isAvailable()).toBe(true);
      docker.ping.mockRejectedValueOnce(new Error('gone'));
      expect(await executor.isAvailable()).toBe(false);
    });

    it('removes its containers when it disconnects', async () => {
      const box = container(finish);
      await execute(box);
      expect(box.remove).not.toHaveBeenCalled();
      await executor.disconnect();
      expect(box.remove).toHaveBeenCalledWith({ force: true });
      expect(await executor.isAvailable()).toBe(false);
    });
  });

  describe('execute', () => {
    it('refuses an empty command', async () => {
      expect(await executor.execute({ command: [] }, config)).toEqual({
        success: false,
        error: 'Command array is empty',
      });
      expect(docker.createContainer).not.toHaveBeenCalled();
    });

    it('returns both streams apart and the exit code', async () => {
      const result = await execute(
        container((stream) => {
          stream.output(1, 'out');
          stream.output(2, 'error msg');
          stream.output(1, 'put');
          stream.emit('end');
        }, 3)
      );
      expect(result).toMatchObject({
        success: true,
        data: { stdout: 'output', stderr: 'error msg', exitCode: 3, timedOut: false },
      });
    });

    it('never reports success for a command Docker gives no exit code of', async () => {
      const result = await execute(container((stream) => stream.emit('close'), null));
      expect(result).toMatchObject({ success: true, data: { exitCode: 1 } });
    });

    it('runs the command as argv, with the environment and directory of the request first', async () => {
      const box = container(finish);
      const command = ['sh', '-c', 'echo "$A"; ls'];
      await execute(
        box,
        { command, env: { A: 'request' }, cwd: '/custom' },
        { env: { A: 'config', B: '2' }, workdir: '/configured' }
      );
      expect(box.exec).toHaveBeenCalledWith({
        Cmd: command,
        Env: ['A=request', 'B=2'],
        WorkingDir: '/custom',
        AttachStdout: true,
        AttachStderr: true,
        AttachStdin: false,
      });
    });

    it('works in the configured directory, else in /workspace', async () => {
      const box = container(finish);
      await execute(box, {}, { workdir: '/configured' });
      await executor.execute({ command: ['run'] }, config);
      expect(box.exec.mock.calls.map(([options]) => options)).toMatchObject([
        { WorkingDir: '/configured' },
        { WorkingDir: '/workspace' },
      ]);
    });

    it('sends stdin and closes it', async () => {
      const box = container(finish);
      await execute(box, { stdin: 'input data' });
      expect(box.exec).toHaveBeenCalledWith(expect.objectContaining({ AttachStdin: true }));
      expect(box.stream.written).toEqual(['input data']);
      expect(box.stream.ended).toBe(true);
    });

    it('caps each output stream', async () => {
      const result = await execute(
        container((stream) => {
          stream.output(1, 'o'.repeat(60_000));
          stream.output(2, 'e'.repeat(60_000));
          stream.emit('end');
        })
      );
      expect(result.success && [result.data.stdout.length, result.data.stderr.length]).toEqual([
        50_000, 50_000,
      ]);
    });
  });

  describe('isolation', () => {
    it('gives a container no network, no capabilities and a PID limit unless asked', async () => {
      await execute(container(finish));
      expect(docker.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          HostConfig: expect.objectContaining({
            NetworkMode: 'none',
            CapDrop: ['ALL'],
            SecurityOpt: ['no-new-privileges'],
            PidsLimit: 100,
            Binds: undefined,
          }),
        })
      );
    });

    it('hands every configured limit, mount and the user to the container', async () => {
      await execute(
        container(finish),
        {},
        {
          user: 'nobody',
          resources: { memory: '512MB', cpus: 0.5, cpuShares: 128, pidsLimit: 50 },
          network: { mode: 'bridge', dns: ['1.1.1.1'] },
          mounts: [
            { source: '/host', target: '/data', readOnly: true },
            { source: '/out', target: '/result' },
          ],
        }
      );
      expect(docker.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          Image: 'alpine:3.19',
          User: 'nobody',
          HostConfig: expect.objectContaining({
            Memory: 512 * 1024 * 1024,
            NanoCpus: 500_000_000,
            CpuShares: 128,
            PidsLimit: 50,
            NetworkMode: 'bridge',
            Dns: ['1.1.1.1'],
            Binds: ['/host:/data:ro', '/out:/result'],
          }),
        })
      );
    });

    it.each([
      [{ memory: '0MB' }, 'Memory limit must be positive: 0MB'],
      [{ memory: 'lots' }, 'Invalid memory format: lots'],
      [{ cpus: 0 }, 'CPU limit must be a positive number: 0'],
      [{ cpus: -1 }, 'CPU limit must be a positive number: -1'],
      [{ cpus: Number.NaN }, 'CPU limit must be a positive number: NaN'],
      [{ pidsLimit: 0 }, 'PID limit must be a positive integer: 0'],
      [{ pidsLimit: -1 }, 'PID limit must be a positive integer: -1'],
    ])('refuses the limit %o instead of running without one', async (resources, error) => {
      expect(await executor.execute({ command: ['run'] }, { ...config, resources })).toEqual({
        success: false,
        error,
      });
      expect(docker.createContainer).not.toHaveBeenCalled();
    });
  });

  describe('a container it can no longer trust', () => {
    it('is removed after a timeout, the output so far returned', async () => {
      const box = container((stream) => stream.output(1, 'partial'));
      const result = await execute(box, { timeout: 20 });
      expect(result).toMatchObject({
        success: true,
        data: { stdout: 'partial', exitCode: 124, timedOut: true },
      });
      expect(box.stream.ended).toBe(true);
      expect(box.remove).toHaveBeenCalledWith({ force: true });
    });

    it('takes the timeout of the config when the request has none', async () => {
      const silent = container(() => undefined);
      expect(await execute(silent, {}, { timeout: 20 })).toMatchObject({
        success: true,
        data: { timedOut: true },
      });
    });

    it('is removed when its stream breaks', async () => {
      const box = container((stream) => stream.emit('error', new Error('socket hang up')));
      expect(await execute(box)).toEqual({
        success: false,
        error: 'Execution failed: socket hang up',
      });
      expect(box.remove).toHaveBeenCalledWith({ force: true });
    });

    it('is removed when the command cannot be started in it', async () => {
      const box = container(finish);
      box.exec.mockRejectedValueOnce(new Error('container is not running'));
      expect(await execute(box)).toMatchObject({ success: false });
      expect(box.remove).toHaveBeenCalledWith({ force: true });
    });
  });
});
