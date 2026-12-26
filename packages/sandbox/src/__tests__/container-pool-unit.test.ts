import { PassThrough } from 'node:stream';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ContainerPool } from '../pool/container-pool';
import type { Docker, DockerContainer } from '../docker-types';

function createMockDocker(): Docker {
  return {
    ping: vi.fn().mockResolvedValue('OK'),
    createContainer: vi.fn().mockImplementation(async () => createMockContainer()),
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({}),
    }),
    pull: vi.fn(),
    modem: {
      followProgress: vi.fn(),
    },
  };
}

let containerId = 0;

function createMockContainer(): DockerContainer {
  return {
    id: `mock-container-${(++containerId).toString()}`,
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    exec: vi.fn().mockResolvedValue(undefined),
  };
}

describe('ContainerPool (unit, mocked Docker)', () => {
  let docker: Docker;
  let pool: ContainerPool;

  beforeEach(() => {
    containerId = 0;
    docker = createMockDocker();
    pool = new ContainerPool(docker, { maxSize: 3, idleTimeoutMs: 60_000 });
  });

  afterEach(async () => {
    await pool.destroyAll();
  });

  it('never hands out a container another execution ran in', async () => {
    const first = await pool.acquire('alpine:3.19', { networkMode: 'none' });
    await pool.release(first);

    const second = await pool.acquire('alpine:3.19', { networkMode: 'none' });

    expect(second.id).not.toBe(first.id);
    expect(first.stop).toHaveBeenCalled();
    expect(first.remove).toHaveBeenCalledWith({ force: true });
  });

  it('starts a fresh container ahead for the next execution with the same settings', async () => {
    const first = await pool.acquire('alpine:3.19', { networkMode: 'none' });
    await pool.release(first);
    await vi.waitFor(() => expect(docker.createContainer).toHaveBeenCalledTimes(2));
    const warm = await (docker.createContainer as ReturnType<typeof vi.fn>).mock.results[1].value;
    await vi.waitFor(() => expect(warm.start).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const second = await pool.acquire('alpine:3.19', { networkMode: 'none' });

    expect(second).toBe(warm);
    expect(second.exec).not.toHaveBeenCalled();
    expect(docker.createContainer).toHaveBeenCalledTimes(2);
  });

  it('keeps starting containers ahead past the size of the pool', async () => {
    const small = new ContainerPool(docker, { maxSize: 1 });
    for (let run = 1; run <= 3; run++) {
      await small.release(await small.acquire('alpine:3.19', {}));
      await vi.waitFor(() => expect(docker.createContainer).toHaveBeenCalledTimes(run + 1));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await small.destroyAll();
  });

  it('reuses a released container with reuseContainers', async () => {
    const reusing = new ContainerPool(docker, { maxSize: 3, reuseContainers: true });
    const container1 = await reusing.acquire('alpine:3.19', { networkMode: 'none' });
    await reusing.release(container1);

    const container2 = await reusing.acquire('alpine:3.19', { networkMode: 'none' });

    expect(container2.id).toBe(container1.id);
    await reusing.destroyAll();
  });

  it('destroys a container still in use on destroyAll', async () => {
    const container = await pool.acquire('alpine:3.19', { networkMode: 'none' });

    await pool.destroyAll();

    expect(container.remove).toHaveBeenCalled();
  });

  it('removes a container once when it is released while the pool shuts down', async () => {
    const container = await pool.acquire('alpine:3.19', { networkMode: 'none' });
    let finishStop!: () => void;
    vi.mocked(container.stop).mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishStop = resolve))
    );

    const shutdown = pool.destroyAll();
    const release = pool.release(container, { corrupted: true });
    let shutDown = false;
    void shutdown.then(() => (shutDown = true));
    await Promise.resolve();
    expect(shutDown).toBe(false);

    finishStop();
    await Promise.all([shutdown, release]);

    expect(container.stop).toHaveBeenCalledTimes(1);
    expect(container.remove).toHaveBeenCalledTimes(1);
  });

  it('waits on destroyAll for a container a release is still removing', async () => {
    const container = await pool.acquire('alpine:3.19', { networkMode: 'none' });
    let finishRemove!: () => void;
    vi.mocked(container.remove).mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishRemove = resolve))
    );

    const release = pool.release(container, { corrupted: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    let shutDown = false;
    const shutdown = pool.destroyAll().then(() => (shutDown = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shutDown).toBe(false);

    finishRemove();
    await Promise.all([release, shutdown]);
    expect(shutDown).toBe(true);
    expect(container.remove).toHaveBeenCalledTimes(1);
  });

  it('removes a container that comes up while the pool shuts down, and waits for it', async () => {
    const late = createMockContainer();
    let finishCreate!: () => void;
    vi.mocked(docker.createContainer).mockImplementationOnce(
      () => new Promise<DockerContainer>((resolve) => (finishCreate = () => resolve(late)))
    );

    const acquire = pool.acquire('alpine:3.19', { networkMode: 'none' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    let shutDown = false;
    const shutdown = pool.destroyAll().then(() => (shutDown = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shutDown).toBe(false);

    finishCreate();
    await expect(acquire).rejects.toThrow('Container pool is shut down');
    await shutdown;
    expect(late.remove).toHaveBeenCalledWith({ force: true });
  });

  it('refuses to hand out a container once the pool is shut down', async () => {
    const idle = new ContainerPool(docker, {
      maxSize: 3,
      idleTimeoutMs: 60_000,
      reuseContainers: true,
    });
    const container = await idle.acquire('alpine:3.19', { networkMode: 'none' });
    await idle.release(container);
    const created = vi.mocked(docker.createContainer).mock.calls.length;

    await idle.destroyAll();

    await expect(idle.acquire('alpine:3.19', { networkMode: 'none' })).rejects.toThrow(
      'Container pool is shut down'
    );
    expect(vi.mocked(docker.createContainer).mock.calls.length).toBe(created);
  });

  it('never keeps a corrupted container, also with reuseContainers', async () => {
    const reusing = new ContainerPool(docker, { maxSize: 3, reuseContainers: true });
    const container = await reusing.acquire('alpine:3.19', {});
    await reusing.release(container, { corrupted: true });

    expect(container.remove).toHaveBeenCalledWith({ force: true });
    expect((await reusing.acquire('alpine:3.19', {})).id).not.toBe(container.id);
    await reusing.destroyAll();
  });

  describe('an image that is not there yet', () => {
    const pull = (pullError: Error | null, progressError: Error | null = null) => {
      vi.mocked(docker.getImage).mockReturnValue({
        inspect: () => Promise.reject(new Error('no such image')),
      });
      vi.mocked(docker.pull).mockImplementation((_image, callback) =>
        callback(pullError, new PassThrough())
      );
      vi.mocked(docker.modem.followProgress).mockImplementation((_stream, callback) =>
        callback(progressError, [])
      );
      return pool.acquire('new-image:latest', {});
    };

    it('is pulled before the container is created', async () => {
      await pull(null);
      expect(docker.pull).toHaveBeenCalledWith('new-image:latest', expect.any(Function));
      expect(docker.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({ Image: 'new-image:latest' })
      );
    });

    it('fails the execution when the pull does, at its start or halfway', async () => {
      await expect(pull(new Error('denied'))).rejects.toThrow('denied');
      await expect(pull(null, new Error('connection lost'))).rejects.toThrow('connection lost');
      expect(docker.createContainer).not.toHaveBeenCalled();
    });
  });

  it('keeps at most maxSize containers warm', async () => {
    const containers = await Promise.all(
      Array.from({ length: 5 }, () => pool.acquire('alpine:3.19', {}))
    );
    await Promise.all(containers.map((container) => pool.release(container)));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(docker.createContainer).toHaveBeenCalledTimes(5 + 3);
  });

  it('removes a container nothing used for the idle timeout, not one in use', async () => {
    vi.useFakeTimers();
    try {
      const reusing = new ContainerPool(docker, { idleTimeoutMs: 1_000, reuseContainers: true });
      const [idle, used] = [await reusing.acquire('a', {}), await reusing.acquire('b', {})];
      await reusing.release(idle);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(idle.remove).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(idle.remove).toHaveBeenCalledTimes(1);
      expect(used.remove).not.toHaveBeenCalled();
      expect((await reusing.acquire('a', {})).id).not.toBe(idle.id);
      await reusing.destroyAll();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('with a Docker that fails', () => {
    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('still removes a container that cannot be stopped', async () => {
      const container = await pool.acquire('alpine:3.19', {});
      vi.mocked(container.stop).mockRejectedValue(new Error('no answer'));
      await pool.release(container);
      expect(container.remove).toHaveBeenCalledWith({ force: true });
    });

    it('goes on after a removal and a warm container that failed', async () => {
      const container = await pool.acquire('alpine:3.19', {});
      vi.mocked(container.remove).mockRejectedValue(new Error('busy'));
      vi.mocked(docker.createContainer).mockRejectedValueOnce(new Error('out of disk'));
      await pool.release(container);
      await new Promise((resolve) => setTimeout(resolve, 0));

      const next = await pool.acquire('alpine:3.19', {});
      expect(next.start).toHaveBeenCalled();
    });
  });

  it('destroys a released container beyond maxSize with reuseContainers', async () => {
    pool = new ContainerPool(docker, { maxSize: 3, reuseContainers: true });
    for (let i = 0; i < 3; i++) {
      const c = await pool.acquire('alpine:3.19', { networkMode: 'none' });
      await pool.release(c);
    }

    const extraContainer = await pool.acquire('alpine:3.19', { networkMode: 'none' });
    const extraContainer2 = await pool.acquire('alpine:3.19', { networkMode: 'none' });
    const extraContainer3 = await pool.acquire('alpine:3.19', { networkMode: 'none' });
    const overflow = await pool.acquire('alpine:3.19', { networkMode: 'none' });

    await pool.release(extraContainer);
    await pool.release(extraContainer2);
    await pool.release(extraContainer3);
    await pool.release(overflow);

    expect(overflow.stop).toHaveBeenCalled();
    expect(overflow.remove).toHaveBeenCalled();
  });
});
