import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { HostManager, type HostManagerOptions } from '../server/host-manager.js';
import type { HostStatus } from '../protocol.js';

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'project',
  'src',
  'cogitator.ts'
);
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** The host of a project whose registry is `registry`, and what it told the studio. */
function host(registry: string, options: Partial<HostManagerOptions> = {}) {
  const projectDir = mkdtempSync(join(tmpdir(), 'cogitator-studio-host-'));
  mkdirSync(join(projectDir, 'src'));
  writeFileSync(join(projectDir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(projectDir, 'src', 'cogitator.ts'), registry);
  const statuses: HostStatus[] = [];
  const lost: string[] = [];
  const manager = new HostManager({
    projectDir,
    studioDir: join(projectDir, 'studio'),
    watch: false,
    onStatus: (status) => statuses.push(status),
    onEvent: () => undefined,
    onLost: (reason) => lost.push(reason),
    ...options,
  });
  cleanups.push(
    () => rmSync(projectDir, { recursive: true, force: true }),
    () => manager.close()
  );
  manager.start();
  const pids = () => readFileSync(join(projectDir, 'pids'), 'utf-8').trim().split('\n').map(Number);
  return { manager, statuses, lost, pids };
}

describe('HostManager', () => {
  it('says how the project process ended when it ends while it loads', async () => {
    const { manager } = host(`console.error('no database here'); process.exit(3);`);
    await expect(manager.ready()).rejects.toThrow(
      'The project process exited (code 3):\nno database here'
    );
    await expect(manager.request({ type: 'triggers.state' })).rejects.toThrow('exited (code 3)');
  });

  it('gives up on a project that never finishes loading', async () => {
    const { manager, statuses } = host(
      `setInterval(() => {}, 1000); await new Promise(() => {});`,
      { loadTimeoutMs: 100 }
    );
    await expect(manager.ready()).rejects.toThrow('The project took longer than 0.1 s to load');
    expect(statuses.map((status) => status.state)).toEqual(['starting', 'failed']);
  });

  it('gives the error of a registry without a runtime', async () => {
    const { manager } = host(`export const agents = {};`);
    await expect(manager.ready()).rejects.toThrow('does not export the runtime as `cogitator`');
  });

  it('fails what was going on when the project reloads, then runs the new code', async () => {
    const { manager, statuses, lost } = host(`export * from ${JSON.stringify(FIXTURE)};`);
    await manager.ready();
    const asked = expect(manager.request({ type: 'triggers.state' })).rejects.toThrow(
      'The project reloaded: src/a.ts changed'
    );
    await Promise.resolve();

    await manager.restart('src/a.ts changed');
    await asked;
    await manager.ready();

    expect(lost).toEqual(['The project reloaded during the run (src/a.ts changed)']);
    expect(statuses.map((status) => status.state)).toEqual([
      'starting',
      'ready',
      'restarting',
      'starting',
      'ready',
    ]);
  });

  it('leaves one process when the project changes again while it is stopping', async () => {
    const { manager, pids } = host(
      `import { appendFileSync } from 'node:fs';
      appendFileSync('pids', process.pid + '\\n');
      export * from ${JSON.stringify(FIXTURE)};`
    );
    await manager.ready();
    await Promise.all(['a', 'b', 'c'].map((file) => manager.restart(`${file} changed`)));
    await manager.ready();

    expect(pids()).toHaveLength(2);
    expect(pids().map(isAlive)).toEqual([false, true]);

    const reload = manager.restart('d changed');
    await manager.close();
    await reload;
    expect(pids().filter(isAlive)).toEqual([]);
  });

  it('starts nothing again once it is closed', async () => {
    const { manager, statuses } = host(`export const agents = {};`);
    await manager.close();
    await manager.restart('src/a.ts changed');
    expect(statuses.map((status) => status.state)).toEqual(['starting']);
  });
});
