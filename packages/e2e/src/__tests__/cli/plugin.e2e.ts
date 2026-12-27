import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFakeOllama } from '../../helpers/fake-ollama';

const CLI = fileURLToPath(new URL('../../../../cli/dist/index.js', import.meta.url));
const FIXTURE = fileURLToPath(
  new URL('../../../../core/src/__tests__/fixtures/plugins/deploy-tools', import.meta.url)
);

let base: string;

/** Runs the CLI without blocking, so a server of this process can answer it */
function cli(
  args: string[],
  env: NodeJS.ProcessEnv = {}
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: join(base, 'project'),
      env: {
        ...process.env,
        FORCE_COLOR: '0',
        NO_COLOR: '1',
        HOME: join(base, 'home'),
        USERPROFILE: join(base, 'home'),
        CLAUDE_CONFIG_DIR: join(base, 'home', '.claude'),
        COGITATOR_PLUGINS_DIR: join(base, 'plugins'),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'e2e-cli-plugin-')));
  mkdirSync(join(base, 'project'));
  mkdirSync(join(base, 'home'));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('CLI: cogitator plugin', () => {
  it('installs a Claude Code plugin from a local marketplace, and removes it', async () => {
    const market = join(base, 'market');
    cpSync(FIXTURE, join(market, 'plugins', 'deploy-tools'), { recursive: true });
    write(
      join(market, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({
        name: 'cli-market',
        owner: { name: 'E2E' },
        plugins: [{ name: 'deploy-tools', source: './plugins/deploy-tools' }],
      })
    );
    const list = async () =>
      JSON.parse((await cli(['plugin', 'list', '--json'])).stdout) as unknown[];

    const added = await cli(['plugin', 'marketplace', 'add', market, '--json']);
    expect(added.status, added.stderr).toBe(0);
    const installed = await cli(['plugin', 'install', 'deploy-tools@cli-market', '--json']);
    expect(installed.status, installed.stderr).toBe(0);
    expect(JSON.parse(installed.stdout)).toMatchObject({
      outcome: 'ok',
      pluginId: 'deploy-tools@cli-market',
      version: '1.2.0',
    });
    expect(await list()).toEqual([
      expect.objectContaining({ id: 'deploy-tools@cli-market', enabled: true }),
    ]);

    const removed = await cli(['plugin', 'uninstall', 'deploy-tools@cli-market', '--json']);
    expect(removed.status, removed.stderr).toBe(0);
    expect(await list()).toEqual([]);
  });

  it('runs the eval suite of a plugin on a model, and exits 1 when a case fails', async () => {
    const plugin = join(base, 'project', 'echo-plugin');
    write(
      join(plugin, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'echo-plugin', version: '1.0.0' })
    );
    for (const [name, pattern] of [
      ['echoes', 'ECHO-OK'],
      ['sings', 'LA-LA'],
    ]) {
      const dir = join(plugin, 'evals', name);
      write(join(dir, 'prompt.md'), '---\nruns: 1\nmax_turns: 2\n---\n\nSay ECHO-OK\n');
      write(join(dir, 'graders', 'replied.md'), `---\ntype: regex\npattern: ${pattern}\n---\n`);
    }
    const ollama = await startFakeOllama(() => ({ content: 'ECHO-OK' }), ['scripted']);
    try {
      const result = await cli(
        ['plugin', 'eval', plugin, '--model', 'ollama/scripted', '--ablation', 'none', '--json'],
        { OLLAMA_URL: ollama.url, OLLAMA_HOST: '', OLLAMA_API_KEY: '' }
      );

      expect(result.status, result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        schemaVersion: 1,
        aggregates: { casesPassed: 1, casesTotal: 2 },
      });
      expect(ollama.requests).toHaveLength(2);
      expect(ollama.requests[0].messages.at(-1)?.content).toContain('Say ECHO-OK');
    } finally {
      await ollama.close();
    }
  });
});
