import { describe, it, expect, vi, afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectStatus, statusCommand } from '../commands/status.js';
import { fakeDocker, type FakeDocker } from './helpers/fake-docker.js';

describe.skipIf(process.platform === 'win32')('cogitator status', () => {
  let tools: string;
  let docker: FakeDocker;
  let dir: string;

  beforeAll(() => {
    tools = mkdtempSync(join(tmpdir(), 'cli-status-tools-'));
    docker = fakeDocker(tools);
  });

  afterAll(() => rmSync(tools, { recursive: true, force: true }));

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'cli-status-')));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    for (const key of Object.keys(process.env)) {
      if (/^(COGITATOR_|OLLAMA_)/.test(key)) vi.stubEnv(key, undefined);
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ models: [] }))
    );
    docker.reset();
    docker.install();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('asks Docker for services only when it runs and the project has some', async () => {
    expect((await collectStatus()).docker).toEqual({ available: true, services: [] });

    writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n');
    docker.fail('info', 'Cannot connect to the Docker daemon');
    expect((await collectStatus()).docker).toEqual({ available: false, services: [] });
    expect(docker.calls().map((call) => call.args.split(' ')[0])).toEqual(['info', 'info']);
  });

  it('tells running services from stopped ones, as JSON and on the terminal', async () => {
    writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n');
    docker.answer(
      'compose ps',
      JSON.stringify([
        { Name: 'api', State: 'running', Status: 'Up 2 minutes', Health: 'healthy' },
        { Name: 'worker', State: 'exited', Status: 'Exited (1)', Health: '' },
      ])
    );
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => void printed.push(String(line)));

    await statusCommand.parseAsync([], { from: 'user' });
    expect(printed.join('\n')).toMatch(/api .*running.*healthy.*Up 2 minutes/);
    expect(printed.join('\n')).toMatch(/worker .*exited.*Exited \(1\)/);

    printed.length = 0;
    await statusCommand.parseAsync(['--json'], { from: 'user' });
    expect(JSON.parse(printed.join('\n'))).toEqual({
      ok: true,
      docker: {
        available: true,
        compose: join(dir, 'compose.yaml'),
        services: [
          {
            name: 'api',
            state: 'running',
            running: true,
            health: 'healthy',
            status: 'Up 2 minutes',
          },
          { name: 'worker', state: 'exited', running: false, status: 'Exited (1)' },
        ],
      },
      ollama: { url: 'http://localhost:11434', running: true },
    });
  });

  it('gives the reason in one line when Docker cannot list the services', async () => {
    writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n');
    docker.fail('compose ps', 'yaml: line 3: mapping values are not allowed\nsecond line');
    const { docker: report } = await collectStatus();
    expect(report).toMatchObject({ compose: join(dir, 'compose.yaml'), services: [] });
    expect(report.error).toBeTruthy();
    expect(report.error).not.toContain('\n');
  });
});
