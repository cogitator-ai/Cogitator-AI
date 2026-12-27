import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../../../cli/dist/index.js', import.meta.url));
const SCRATCH_ROOT = fileURLToPath(new URL('../../../.tmp-cli-e2e', import.meta.url));

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): CliResult {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...env },
    encoding: 'utf-8',
    timeout: 120_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return predicate();
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('CLI binary', () => {
  let workDir: string;

  beforeAll(() => {
    mkdirSync(SCRATCH_ROOT, { recursive: true });
  });

  afterAll(() => {
    rmSync(SCRATCH_ROOT, { recursive: true, force: true });
  });

  beforeEach(() => {
    workDir = mkdtempSync(join(SCRATCH_ROOT, 'project-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  describe('skill', () => {
    it('creates a skill that loads, and asks for the variable it needs', () => {
      const create = cli(['skill', 'create', 'weather-api', '--template', 'api'], workDir);
      expect(create.status).toBe(0);
      expect(existsSync(join(workDir, 'skills/weather-api/skill.ts'))).toBe(true);
      expect(existsSync(join(workDir, 'skills/weather-api/tools/weather-api.ts'))).toBe(true);

      const missingEnv = cli(['skill', 'validate', 'skills/weather-api'], workDir, {
        WEATHER_API_API_KEY: '',
      });
      expect(missingEnv.status).toBe(1);
      expect(missingEnv.stdout).toContain('WEATHER_API_API_KEY');

      const valid = cli(['skill', 'validate', 'skills/weather-api'], workDir, {
        WEATHER_API_API_KEY: 'test-key',
      });
      expect(valid.stdout).toContain('Skill is valid');
      expect(valid.status).toBe(0);
    });
  });

  describe.skipIf(process.platform === 'win32')('daemon', () => {
    it('runs a gateway module in the background and stops it gracefully', async () => {
      writeFileSync(
        join(workDir, 'gateway.mjs'),
        `let timer;
export const gateway = {
  stats: { uptime: 0, activeSessions: 0, totalSessions: 0, messagesToday: 0, connectedChannels: ['e2e'] },
  async start() { timer = setInterval(() => {}, 1000); console.log('E2E_GATEWAY_STARTED'); },
  async stop() { clearInterval(timer); console.log('E2E_GATEWAY_STOPPED'); },
};
`
      );

      const start = cli(['daemon', 'start', '-c', 'gateway.mjs'], workDir);
      expect(start.status).toBe(0);
      const pidMatch = /PID: (\d+)/.exec(start.stdout);
      expect(pidMatch).not.toBeNull();
      const pid = Number(pidMatch?.[1]);
      const logFile = join(workDir, '.cogitator/daemon.log');

      try {
        const started = await waitFor(
          () =>
            existsSync(logFile) && readFileSync(logFile, 'utf-8').includes('E2E_GATEWAY_STARTED')
        );
        expect(started).toBe(true);
        expect(isAlive(pid)).toBe(true);

        const status = cli(['daemon', 'status'], workDir);
        expect(status.stdout).toContain('running');
        expect(status.stdout).toContain(String(pid));

        const stop = cli(['daemon', 'stop'], workDir);
        expect(stop.status).toBe(0);
        expect(stop.stdout).toContain('Daemon stopped');
        expect(await waitFor(() => !isAlive(pid))).toBe(true);
        expect(readFileSync(logFile, 'utf-8')).toContain('E2E_GATEWAY_STOPPED');
        expect(existsSync(join(workDir, '.cogitator/daemon.pid'))).toBe(false);
      } finally {
        if (isAlive(pid)) process.kill(pid, 'SIGKILL');
      }
    });
  });
});
