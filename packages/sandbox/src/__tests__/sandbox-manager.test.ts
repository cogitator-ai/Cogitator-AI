import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxConfig, SandboxManagerConfig } from '@cogitator-ai/types';
import { DockerSandboxExecutor } from '../executors/docker';
import { NativeSandboxExecutor } from '../executors/native';
import { WasmSandboxExecutor } from '../executors/wasm';
import { SandboxManager } from '../sandbox-manager';

const done = {
  success: true as const,
  data: { stdout: '', stderr: '', exitCode: 0, timedOut: false, duration: 1 },
};

describe('SandboxManager', () => {
  const managers: SandboxManager[] = [];
  const create = (config?: SandboxManagerConfig) => {
    const manager = new SandboxManager(config);
    managers.push(manager);
    return manager;
  };
  const connect = (docker: boolean, wasm = false) => ({
    docker: vi
      .spyOn(DockerSandboxExecutor.prototype, 'connect')
      .mockResolvedValue(
        docker ? { success: true, data: undefined } : { success: false, error: 'no docker' }
      ),
    wasm: vi
      .spyOn(WasmSandboxExecutor.prototype, 'connect')
      .mockResolvedValue(
        wasm ? { success: true, data: undefined } : { success: false, error: 'no wasm' }
      ),
  });

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await Promise.all(managers.splice(0).map((manager) => manager.shutdown()));
    vi.restoreAllMocks();
  });

  it('initializes executors only once under concurrent calls', async () => {
    const connects = connect(false);
    const manager = create();
    await Promise.all([
      manager.initialize(),
      manager.execute({ command: ['echo', 'a'] }, { type: 'native' }),
      manager.isDockerAvailable(),
    ]);
    expect(connects.docker).toHaveBeenCalledTimes(1);
    expect(connects.wasm).toHaveBeenCalledTimes(1);
  });

  it('keeps the default limits, network and variables a call does not set itself', async () => {
    connect(true);
    const execute = vi.spyOn(DockerSandboxExecutor.prototype, 'execute').mockResolvedValue(done);
    const manager = create({
      defaults: {
        image: 'node:24',
        timeout: 5_000,
        resources: { memory: '256MB', pidsLimit: 20 },
        network: { mode: 'none' },
        env: { A: 'default', B: 'default' },
      },
    });
    const request = { command: ['run'] };
    await manager.execute(request, {
      type: 'docker',
      timeout: 10,
      resources: { cpus: 1 },
      network: { dns: ['1.1.1.1'] },
      env: { B: 'call' },
    });

    expect(execute).toHaveBeenCalledWith(request, {
      type: 'docker',
      image: 'node:24',
      timeout: 10,
      resources: { memory: '256MB', pidsLimit: 20, cpus: 1 },
      network: { mode: 'none', dns: ['1.1.1.1'] },
      env: { A: 'default', B: 'call' },
    });
  });

  it('runs a Docker command on the host with the defaults when no daemon answers', async () => {
    const manager = create({
      docker: { socketPath: join(tmpdir(), 'cogitator-no-docker.sock') },
      defaults: { env: { FROM_DEFAULTS: 'yes' } },
    });
    expect(await manager.isDockerAvailable()).toBe(false);
    const result = await manager.execute(
      { command: ['echo $FROM_DEFAULTS'] },
      { type: 'docker', image: 'alpine:3.19' }
    );
    expect(result).toMatchObject({ success: true, data: { stdout: 'yes\n' } });
  });

  it('refuses to run a Docker command on the host with allowNativeFallback: false', async () => {
    connect(false);
    const native = vi.spyOn(NativeSandboxExecutor.prototype, 'execute');
    const result = await create({ allowNativeFallback: false }).execute(
      { command: ['true'] },
      { type: 'docker', image: 'alpine:3.19' }
    );
    expect(result).toEqual({
      success: false,
      error: expect.stringContaining('allowNativeFallback is false'),
    });
    expect(native).not.toHaveBeenCalled();
  });

  it('warns once when it runs Docker commands on the host', async () => {
    connect(false);
    const manager = create();
    await manager.execute({ command: ['echo', 'a'] }, { type: 'docker' });
    await manager.execute({ command: ['echo', 'b'] }, { type: 'docker' });
    const warnings = vi.mocked(console.warn).mock.calls.map(([message]) => String(message));
    expect(warnings.filter((message) => message.includes('UNSANDBOXED'))).toHaveLength(1);
  });

  it('never runs a WASM tool or an unknown type in another sandbox', async () => {
    connect(true);
    const others = [
      vi.spyOn(DockerSandboxExecutor.prototype, 'execute'),
      vi.spyOn(NativeSandboxExecutor.prototype, 'execute'),
    ];
    const manager = create();
    expect(
      await manager.execute({ command: [], stdin: '{}' }, { type: 'wasm', wasmModule: 'tool.wasm' })
    ).toEqual({
      success: false,
      error: 'WASM sandbox unavailable: install @extism/extism to run WASM tools',
    });
    const unknown = { type: 'vm' } as unknown as SandboxConfig;
    expect(await manager.execute({ command: ['true'] }, unknown)).toEqual({
      success: false,
      error: "Sandbox type 'vm' not available",
    });
    for (const execute of others) expect(execute).not.toHaveBeenCalled();
  });

  it('disconnects its executors on shutdown, also while they still connect, and starts again', async () => {
    const connects = connect(true, true);
    const disconnects = [
      vi.spyOn(DockerSandboxExecutor.prototype, 'disconnect'),
      vi.spyOn(WasmSandboxExecutor.prototype, 'disconnect'),
    ];
    const manager = create();
    void manager.initialize();
    await manager.shutdown();
    for (const disconnect of disconnects) expect(disconnect).toHaveBeenCalledTimes(1);

    const again = await manager.execute({ command: ['echo', 'again'] }, { type: 'native' });
    expect(again).toMatchObject({ success: true, data: { stdout: 'again\n' } });
    expect(connects.docker).toHaveBeenCalledTimes(2);
  });
});
