import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, vi } from 'vitest';
import type Dockerode from 'dockerode';
import type { Docker } from '../docker-types';
import { DockerSandboxExecutor } from '../executors/docker';
import { ContainerPool } from '../pool/container-pool';
import { dockerConnectionCandidates } from '../utils/docker-connection';

const IMAGE = 'alpine:3.19';

async function connectDocker(): Promise<Dockerode | null> {
  const Client = (await import('dockerode')).default;
  for (const options of dockerConnectionCandidates()) {
    const client = new Client(options);
    try {
      await client.ping();
      return client;
    } catch {
      continue;
    }
  }
  return null;
}

const docker = await connectDocker();

describe.skipIf(!docker)('sandbox containers on a real Docker', { concurrent: true }, () => {
  const mounting = async (dir: string) => {
    const found = await docker!.listContainers({ all: true, filters: { volume: [dir] } });
    return found.map((info) => info.Id);
  };
  const withDir = async (body: (dir: string) => Promise<void>) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-mount-')));
    try {
      await body(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('confines a command and returns its output, with the container removed after', async ({
    expect,
  }) => {
    await withDir(async (dir) => {
      chmodSync(dir, 0o755);
      writeFileSync(join(dir, 'input.txt'), 'from the host');
      const executor = new DockerSandboxExecutor();
      expect(await executor.connect()).toMatchObject({ success: true });
      try {
        const script = [
          'cat /data/input.txt; echo',
          'grep -E "^(CapEff|NoNewPrivs)" /proc/self/status | tr -s "\\t" " "',
          'ls /sys/class/net',
          'echo "uid $(id -u) in $(pwd) with $NAME, stdin $(cat)"',
          'echo changed > /data/input.txt',
          'exit 7',
        ].join('\n');
        const result = await executor.execute(
          {
            command: ['sh', '-c', script],
            env: { NAME: 'a value; $(id)' },
            cwd: '/tmp',
            stdin: 'piped',
          },
          {
            type: 'docker',
            image: IMAGE,
            user: '1000',
            mounts: [{ source: dir, target: '/data', readOnly: true }],
          }
        );
        if (!result.success) throw new Error(result.error);
        expect(result.data).toMatchObject({ exitCode: 7, timedOut: false });
        const lines = result.data.stdout.trimEnd().split('\n');
        expect(lines).toEqual(
          expect.arrayContaining([
            'from the host',
            'CapEff: 0000000000000000',
            'NoNewPrivs: 1',
            'lo',
            'uid 1000 in /tmp with a value; $(id), stdin piped',
          ])
        );
        expect(lines.filter((line) => /^(eth|en|wl)/.test(line))).toEqual([]);
        expect(result.data.stderr).toContain('Read-only file system');
        expect(readFileSync(join(dir, 'input.txt'), 'utf8')).toBe('from the host');
      } finally {
        await executor.disconnect();
      }
      expect(await mounting(dir)).toEqual([]);
    });
  }, 60_000);

  it('ends a command that runs out of time by removing its container', async ({ expect }) => {
    await withDir(async (dir) => {
      const executor = new DockerSandboxExecutor({ pool: { reuseContainers: true } });
      await executor.connect();
      try {
        const result = await executor.execute(
          { command: ['sh', '-c', 'echo started; sleep 60'], timeout: 1_000 },
          { type: 'docker', image: IMAGE, mounts: [{ source: dir, target: '/data' }] }
        );
        expect(result).toMatchObject({
          success: true,
          data: { stdout: 'started\n', exitCode: 124, timedOut: true },
        });
        expect(await mounting(dir)).toEqual([]);
      } finally {
        await executor.disconnect();
      }
    });
  }, 60_000);

  it('gives each execution a container of its own, or the same one with reuseContainers', async ({
    expect,
  }) => {
    await withDir(async (dir) => {
      const client = docker as unknown as Docker;
      const options = { networkMode: 'none', mounts: [{ source: dir, target: '/data' }] };
      const fresh = new ContainerPool(client, { maxSize: 2 });
      const reusing = new ContainerPool(client, { maxSize: 2, reuseContainers: true });
      try {
        const [first, kept] = await Promise.all([
          fresh.acquire(IMAGE, options),
          reusing.acquire(IMAGE, options),
        ]);
        await Promise.all([fresh.release(first), reusing.release(kept)]);
        expect((await fresh.acquire(IMAGE, options)).id).not.toBe(first.id);
        expect((await reusing.acquire(IMAGE, options)).id).toBe(kept.id);
      } finally {
        await Promise.all([fresh.destroyAll(), reusing.destroyAll()]);
      }
      await vi.waitFor(async () => expect(await mounting(dir)).toEqual([]));
    });
  }, 60_000);
});
