import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { buildCommand, createGatewayEntry } from '../commands/build.js';

describe('createGatewayEntry', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-build-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('imports the config by absolute path', () => {
    const entry = createGatewayEntry('/p/with "quote"/gateway.ts');
    expect(entry).toContain('import * as entry from "/p/with \\"quote\\"/gateway.ts";');
  });

  it('starts the exported gateway and registers shutdown handlers', async () => {
    const gatewayPath = join(dir, 'gateway.mjs');
    writeFileSync(
      gatewayPath,
      `export const calls = [];
export const gateway = {
  stats: { connectedChannels: ['webchat'] },
  async start() { calls.push('start'); },
  async stop() { calls.push('stop'); },
};`
    );
    const entryPath = join(dir, 'entry.mjs');
    writeFileSync(entryPath, createGatewayEntry(gatewayPath));

    const once = vi.spyOn(process, 'once');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await import(pathToFileURL(entryPath).href);
    const mod: { calls: string[] } = await import(gatewayPath);

    expect(mod.calls).toEqual(['start']);
    expect(once.mock.calls.map(([event]) => event)).toEqual(
      expect.arrayContaining(['SIGINT', 'SIGTERM'])
    );
    expect(log).toHaveBeenCalledWith('[cogitator] Gateway started: webchat');

    for (const [event, listener] of once.mock.calls) {
      if (event === 'SIGINT' || event === 'SIGTERM') process.removeListener(event, listener);
    }
  });

  it('is a no-op for modules without a gateway export', async () => {
    const modulePath = join(dir, 'plain.mjs');
    writeFileSync(modulePath, 'export const value = 1;');
    const entryPath = join(dir, 'entry-plain.mjs');
    writeFileSync(entryPath, createGatewayEntry(modulePath));
    const once = vi.spyOn(process, 'once');
    await import(pathToFileURL(entryPath).href);
    expect(once).not.toHaveBeenCalled();
  });
});

interface BuildTestState {
  calls: string[];
}

const testGlobal = globalThis as { cliBuildTest?: BuildTestState };

describe('cogitator build', () => {
  let dir: string;
  let once: MockInstance<typeof process.once>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-build-project-'));
    once = vi.spyOn(process, 'once');
  });
  afterEach(() => {
    for (const [event, listener] of once.mock.calls) {
      if (event === 'SIGINT' || event === 'SIGTERM') process.removeListener(event, listener);
    }
    delete testGlobal.cliBuildTest;
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('bundles the code of a TypeScript project and leaves its packages to node_modules', async () => {
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'node_modules', 'addon'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'addon', 'index.js'), "exports.first = 'addon';\n");
    writeFileSync(join(dir, 'src', 'second.ts'), "export const second: string = 'start';\n");
    writeFileSync(
      join(dir, 'src', 'gateway.ts'),
      `import addon from 'addon';
import { second } from './second.js';
const state: { calls: string[] } = { calls: [] };
(globalThis as { cliBuildTest?: typeof state }).cliBuildTest = state;
export const gateway = {
  async start(): Promise<void> { state.calls.push(addon.first, second); },
  async stop(): Promise<void> { state.calls.push('stop'); },
};`
    );
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await buildCommand.parseAsync(['--quiet', '--no-sourcemap'], { from: 'user' });

    const outfile = join(dir, 'dist', 'cogitator.mjs');
    expect(readFileSync(outfile, 'utf-8')).toMatch(/from ["']addon["']/);

    await import(pathToFileURL(outfile).href);
    expect(testGlobal.cliBuildTest?.calls).toEqual(['addon', 'start']);
  });
});
