import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode, type PluginPermissionsSpec } from '@cogitator-ai/types';
import {
  loaderVariableOf,
  MAX_PLUGIN_READ_BYTES,
  pluginCapabilities,
  PluginPermissions,
} from '../plugins/capabilities';

const DENIED = { code: ErrorCode.PLUGIN_PERMISSION_DENIED };

let base: string;
let project: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cog-capabilities-')));
  project = join(base, 'project');
  mkdirSync(join(project, 'docs', 'private'), { recursive: true });
  writeFileSync(join(project, 'docs', 'open.md'), 'open');
  writeFileSync(join(project, 'docs', 'private', 'plan.md'), 'plan');
  writeFileSync(join(base, 'outside.md'), 'outside');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const permissions = (granted?: PluginPermissionsSpec, hostDeny: string[] = []) =>
  new PluginPermissions('p@x', granted, hostDeny, project);

const capabilities = (
  granted?: PluginPermissionsSpec,
  signal: AbortSignal = new AbortController().signal
) => pluginCapabilities(permissions(granted), project, signal);

describe('the files of a plugin with permissions', () => {
  const docs = { allow: ['Read(./docs/**)'], deny: ['Read(./docs/private/**)'] };

  it('reads and lists what a rule allows, and nothing a deny rule names', async () => {
    symlinkSync(join(base, 'outside.md'), join(project, 'docs', 'link.md'));
    const { files } = capabilities(docs);
    expect(await files.readFile('docs/open.md')).toBe('open');
    expect(await files.readFile(join(project, 'docs', 'open.md'))).toBe('open');
    const listed = await files.list('docs');
    expect(listed.map((entry) => `${entry.name} ${entry.type}`).sort()).toEqual([
      'link.md other',
      'open.md file',
      'private directory',
    ]);
    await expect(files.readFile('docs/private/plan.md')).rejects.toMatchObject(DENIED);
    await expect(files.list('.')).rejects.toMatchObject(DENIED);
  });

  it('reads nothing outside through a link or dots', async () => {
    symlinkSync(join(base, 'outside.md'), join(project, 'docs', 'link.md'));
    symlinkSync(base, join(project, 'docs', 'up'));
    const { files } = capabilities(docs);
    for (const path of ['docs/link.md', 'docs/up/outside.md', 'docs/../../outside.md']) {
      await expect(files.readFile(path)).rejects.toMatchObject(DENIED);
    }
  });

  it('writes only with an Edit rule, making the folders, and never through a link out', async () => {
    await expect(capabilities(docs).files.writeFile('docs/new.md', 'x')).rejects.toMatchObject(
      DENIED
    );
    expect(existsSync(join(project, 'docs', 'new.md'))).toBe(false);
    const { files } = capabilities({ allow: ['Edit(./out/**)'] });
    await files.writeFile('out/deep/new.md', 'written');
    expect(readFileSync(join(project, 'out', 'deep', 'new.md'), 'utf8')).toBe('written');
    symlinkSync(base, join(project, 'out', 'up'));
    await expect(files.writeFile('out/up/outside.md', 'x')).rejects.toMatchObject(DENIED);
    expect(readFileSync(join(base, 'outside.md'), 'utf8')).toBe('outside');
  });

  it('reads a file of the size limit and refuses a larger one', async () => {
    const { files } = capabilities(docs);
    const file = join(project, 'docs', 'big.bin');
    writeFileSync(file, Buffer.alloc(MAX_PLUGIN_READ_BYTES, 'a'));
    expect(await files.readFile('docs/big.bin')).toHaveLength(MAX_PLUGIN_READ_BYTES);
    writeFileSync(file, Buffer.alloc(MAX_PLUGIN_READ_BYTES + 1, 'a'));
    await expect(files.readFile('docs/big.bin')).rejects.toThrow(/is larger than/);
  });
});

describe('the requests of a plugin with permissions', () => {
  let server: Server;
  let origin: string;
  const received: string[] = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      request.on('end', () => {
        received.push(`${request.method} ${request.url} ${request.headers['x-key'] ?? ''} ${body}`);
        if (request.url === '/away') {
          response.writeHead(302, { location: '/elsewhere' }).end();
        } else if (request.url === '/flood') {
          response.end(Buffer.alloc(MAX_PLUGIN_READ_BYTES + 1, 'a'));
        } else {
          response.writeHead(201, { 'x-answer': 'yes' }).end('made');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    received.length = 0;
  });

  const local = { allow: ['WebFetch(domain:127.0.0.1)'] };

  it('sends what it is given to an allowed host and reads the answer', async () => {
    const response = await capabilities(local).fetch(`${origin}/things`, {
      method: 'POST',
      headers: { 'x-key': 'k' },
      body: 'new',
    });
    expect(response).toMatchObject({ status: 201, text: 'made' });
    expect(response.headers['x-answer']).toBe('yes');
    expect(received).toEqual(['POST /things k new']);
  });

  it('hands a redirect back instead of following it past the rules', async () => {
    const response = await capabilities(local).fetch(`${origin}/away`);
    expect(response).toMatchObject({ status: 302, headers: { location: '/elsewhere' } });
    expect(received).toEqual(['GET /away  ']);
  });

  it('stops at a body larger than the limit', async () => {
    await expect(capabilities(local).fetch(`${origin}/flood`)).rejects.toThrow(/larger than/);
  });

  it.each([
    ['http://127.0.0.2/x', DENIED],
    ['file:///etc/hosts', DENIED],
    ['data:text/plain,hi', DENIED],
    ['not a url', { code: ErrorCode.VALIDATION_ERROR }],
  ])('refuses %s', async (url, error) => {
    await expect(capabilities(local).fetch(url)).rejects.toMatchObject(error);
  });

  it('stops a request when the plugin unloads', async () => {
    const unloaded = AbortSignal.abort(new Error('unloaded'));
    await expect(capabilities(local, unloaded).fetch(`${origin}/x`)).rejects.toThrow('unloaded');
    expect(received).toEqual([]);
  });
});

describe('the commands of a plugin with permissions', () => {
  it('runs an allowed command where it asks to, with its exit code and both streams', async () => {
    const { exec } = capabilities({ allow: ['Bash(cat *)'] });
    expect(await exec('cat open.md missing.md', { cwd: 'docs' })).toMatchObject({
      exitCode: 1,
      stdout: 'open',
      stderr: expect.stringContaining('missing.md'),
      timedOut: false,
    });
  });

  it('starts nothing its rules do not allow, a command chained to an allowed one included', async () => {
    const { exec } = capabilities({ allow: ['Bash(cat *)'] });
    const marker = join(project, 'made');
    for (const command of [`touch ${marker}`, `cat docs/open.md; touch ${marker}`]) {
      await expect(exec(command)).rejects.toMatchObject(DENIED);
    }
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'kills a command at its timeout, and when the plugin unloads, with what it started',
    async () => {
      const granted = { allow: ['Bash(sleep *)'] };
      const late = await capabilities(granted).exec('sleep 30 | sleep 30', { timeoutMs: 30 });
      expect(late).toMatchObject({ exitCode: null, timedOut: true });
      const controller = new AbortController();
      const running = capabilities(granted, controller.signal).exec('sleep 30 | sleep 30');
      setTimeout(() => controller.abort(), 30);
      expect(await running).toMatchObject({ exitCode: null, timedOut: false });
    }
  );

  it('keeps one megabyte of what a command prints', async () => {
    const { exec } = capabilities({ allow: ['Bash(cat *)'], deny: [] });
    writeFileSync(join(project, 'docs', 'long.txt'), Buffer.alloc(3 * 1024 * 1024, 'a'));
    const { stdout } = await exec('cat docs/long.txt');
    expect(stdout).toHaveLength(1024 * 1024);
  });

  it('gives the command only variables that say where programs are', async () => {
    vi.stubEnv('PLUGIN_TEST_SECRET', 'leaked-value');
    try {
      const { stdout } = await capabilities({ allow: ['Bash(printenv)'] }).exec('printenv');
      expect(stdout).toMatch(/^PATH=/m);
      expect(stdout).not.toContain('leaked-value');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('what the rules of a plugin decide', () => {
  type Request = Parameters<PluginPermissions['decide']>[0];
  const granted = {
    allow: [
      'Read(./docs/**)',
      'Bash(git status)',
      'WebFetch(domain:api.example.com)',
      'WebFetch(domain:blocked.example.com)',
      'mcp__github__get_issue',
    ],
    deny: ['Read(./docs/private/**)'],
  };

  it.each<[Request, boolean]>([
    [{ kind: 'read', path: 'docs/a.md' }, true],
    [{ kind: 'read', path: 'docs/private/a.md' }, false],
    [{ kind: 'edit', path: 'docs/a.md' }, false],
    [{ kind: 'command', command: 'git status' }, true],
    [{ kind: 'command', command: 'git status && git push' }, false],
    [{ kind: 'fetch', url: 'https://api.example.com/v1' }, true],
    [{ kind: 'fetch', url: 'https://blocked.example.com/' }, false],
    [{ kind: 'fetch', url: 'https://other.example.com/' }, false],
    [{ kind: 'mcp', server: 'github', tool: 'get_issue' }, true],
    [{ kind: 'mcp', server: 'github', tool: 'delete_repo' }, false],
  ])('%j: %s', async (request, allowed) => {
    const checks = permissions(granted, ['WebFetch(domain:blocked.example.com)']);
    expect((await checks.decide(request)).allowed).toBe(allowed);
  });

  it('allows a plugin without permissions what no deny rule of the host names, files aside', async () => {
    const checks = PluginPermissions.hostDenyOnly(
      'p@x',
      ['mcp__vault', 'Bash(git push *)'],
      project
    );
    const allowed = async (request: Request) => (await checks.decide(request)).allowed;
    expect(await allowed({ kind: 'mcp', server: 'github', tool: 'get_issue' })).toBe(true);
    expect(await allowed({ kind: 'mcp', server: 'vault', tool: 'read' })).toBe(false);
    expect(await allowed({ kind: 'command', command: 'git status' })).toBe(true);
    expect(await allowed({ kind: 'command', command: 'git push origin' })).toBe(false);
    expect(await allowed({ kind: 'read', path: 'docs/open.md' })).toBe(false);
  });

  it.each<[string, PluginPermissionsSpec | undefined, string[], boolean]>([
    ['the Routine rule', { allow: ['Routine'] }, [], true],
    ['no permissions', undefined, [], false],
    ['other rules', { allow: ['Bash', 'Read'] }, [], false],
    ['a rule narrowed to one', { allow: ['Routine(daily)'] }, [], false],
    ['its own deny', { allow: ['Routine'], deny: ['Routine'] }, [], false],
    ['a deny of the host', { allow: ['Routine'] }, ['Routine'], false],
  ])('answers whether a plugin may register routines with %s', (_name, spec, hostDeny, allowed) => {
    const check = () => permissions(spec, hostDeny).checkRoutines();
    if (allowed) expect(check).not.toThrow();
    else expect(check).toThrow(/may not register routines or triggers/);
  });

  it('lets no plugin without permissions register routines', () => {
    const checks = PluginPermissions.hostDenyOnly('p@x', [], project);
    expect(() => checks.checkRoutines()).toThrow(/may not register routines or triggers/);
  });

  it.each([
    ['NODE_OPTIONS', true],
    ['node_options', true],
    ['LD_PRELOAD', true],
    ['npm_config_registry', true],
    ['GIT_SSH_COMMAND', true],
    ['API_KEY', false],
    ['MY_PATH', false],
    ['OLD_LD_FLAGS', false],
  ])('takes %s for a variable that changes what a program loads: %s', (name, expected) => {
    expect(loaderVariableOf(['TOKEN', name])).toBe(expected ? name : undefined);
  });
});
