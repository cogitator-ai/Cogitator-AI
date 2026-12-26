import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ContainerPool,
  SANDBOX_CONTAINER_LABEL,
  type ContainerCreateOptions,
} from '../pool/container-pool';
import { DockerSandboxExecutor, DockerStreamDemuxer } from '../executors/docker';
import type { Docker, DockerContainer } from '../docker-types';

function frame(type: number, data: string): Buffer {
  const payload = Buffer.from(data, 'utf-8');
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

describe('DockerStreamDemuxer', () => {
  it('reassembles frames split across chunks', () => {
    const out: string[] = [];
    const err: string[] = [];
    const demuxer = new DockerStreamDemuxer(
      (d) => out.push(d.toString()),
      (d) => err.push(d.toString())
    );

    const stream = Buffer.concat([
      frame(1, 'hello '),
      frame(2, 'oops'),
      frame(1, ''),
      frame(1, 'world'),
    ]);
    for (const byte of stream) demuxer.push(Buffer.from([byte]));

    expect(out.join('')).toBe('hello world');
    expect(err.join('')).toBe('oops');
  });
});

let containerId = 0;

function createMockDocker(): Docker & { createContainer: ReturnType<typeof vi.fn> } {
  return {
    ping: vi.fn().mockResolvedValue('OK'),
    createContainer: vi.fn().mockImplementation(async (): Promise<DockerContainer> => ({
      id: `container-${++containerId}`,
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      exec: vi.fn(),
    })),
    getImage: vi.fn().mockReturnValue({ inspect: vi.fn().mockResolvedValue({}) }),
    pull: vi.fn(),
    modem: { followProgress: vi.fn() },
  };
}

describe('ContainerPool isolation', () => {
  let pool: ContainerPool | undefined;

  afterEach(async () => {
    await pool?.destroyAll();
  });

  it.each<[string, ContainerCreateOptions]>([
    ['a network', { networkMode: 'bridge' }],
    ['a mount', { mounts: [{ source: '/host/data', target: '/data', readOnly: true }] }],
    ['other DNS servers', { dns: ['1.1.1.1'] }],
    ['another user', { user: 'root' }],
    ['more memory', { memory: 1024 }],
    ['more CPU', { cpus: 2 }],
    ['other CPU shares', { cpuShares: 2 }],
    ['more processes', { pidsLimit: 1000 }],
  ])('never reuses a container created with %s', async (_name, options) => {
    pool = new ContainerPool(createMockDocker(), { maxSize: 5, reuseContainers: true });
    const other = await pool.acquire('alpine:3.19', options);
    await pool.release(other);

    expect((await pool.acquire('alpine:3.19', {})).id).not.toBe(other.id);
    expect((await pool.acquire('alpine:3.19', options)).id).toBe(other.id);
  });

  it('tells images, and a writable mount from a read-only one, apart', async () => {
    pool = new ContainerPool(createMockDocker(), { maxSize: 5, reuseContainers: true });
    const mount = { source: '/host/data', target: '/data' };
    const writable = await pool.acquire('alpine:3.19', { mounts: [mount] });
    await pool.release(writable);

    const readOnly = await pool.acquire('alpine:3.19', { mounts: [{ ...mount, readOnly: true }] });
    const image = await pool.acquire('node:24', { mounts: [mount] });
    expect([readOnly.id, image.id]).not.toContain(writable.id);
  });

  it('removes containers that fail to start', async () => {
    const docker = createMockDocker();
    const broken: DockerContainer = {
      id: 'broken',
      start: vi.fn().mockRejectedValue(new Error('cannot start')),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      exec: vi.fn(),
    };
    docker.createContainer.mockResolvedValueOnce(broken);
    pool = new ContainerPool(docker, { maxSize: 5, idleTimeoutMs: 60_000 });

    await expect(pool.acquire('alpine:3.19', {})).rejects.toThrow('cannot start');
    expect(broken.remove).toHaveBeenCalledWith({ force: true });
  });

  it('labels its containers', async () => {
    const docker = createMockDocker();
    pool = new ContainerPool(docker);
    await pool.acquire('alpine:3.19', {});

    expect(docker.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({ Labels: { [SANDBOX_CONTAINER_LABEL]: 'true' } })
    );
  });
});

describe('DockerSandboxExecutor network allow-lists', () => {
  it('refuses allowedHosts instead of silently allowing all egress', async () => {
    const executor = new DockerSandboxExecutor();
    Object.assign(executor as object, {
      docker: createMockDocker(),
      pool: new ContainerPool(createMockDocker(), { idleTimeoutMs: 60_000 }),
    });

    const result = await executor.execute(
      { command: ['wget', 'https://example.com'] },
      { type: 'docker', network: { mode: 'bridge', allowedHosts: ['example.com'] } }
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('allowedHosts');
    await executor.disconnect();
  });
});
