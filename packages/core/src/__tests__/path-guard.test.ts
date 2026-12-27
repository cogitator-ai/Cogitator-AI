import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { fileWrite } from '../tools/filesystem';
import {
  isPathAllowed,
  resolveReal,
  resolveRealSync,
  restrictFileTools,
} from '../tools/path-guard';
import type { Tool, ToolContext } from '@cogitator-ai/types';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'guard-'));
  dirs.push(root);
  const allowed = join(root, 'allowed');
  const secret = join(root, 'secret');
  mkdirSync(allowed);
  mkdirSync(secret);
  writeFileSync(join(secret, 'key'), 'top secret');
  return { root, allowed, secret };
}

describe('isPathAllowed', () => {
  it('allows paths inside a root, including not-yet-existing files', async () => {
    const { allowed } = sandbox();
    expect(await isPathAllowed(join(allowed, 'a.txt'), [allowed])).toBe(true);
    expect(await isPathAllowed(join(allowed, 'new', 'deep.txt'), [allowed])).toBe(true);
    expect(await isPathAllowed(allowed, [allowed])).toBe(true);
  });

  it('rejects traversal, sibling prefixes and symlink escapes', async () => {
    const { root, allowed, secret } = sandbox();
    mkdirSync(`${allowed}-evil`);
    symlinkSync(secret, join(allowed, 'link'));

    expect(await isPathAllowed(join(allowed, '..', 'secret', 'key'), [allowed])).toBe(false);
    expect(await isPathAllowed(join(`${allowed}-evil`, 'x'), [allowed])).toBe(false);
    expect(await isPathAllowed(join(allowed, 'link', 'key'), [allowed])).toBe(false);
    expect(await isPathAllowed(join(root, 'secret'), [allowed])).toBe(false);
  });

  it('rejects a link to a file that is not there yet, which a write would create', async () => {
    const { allowed, secret } = sandbox();
    symlinkSync(join(secret, 'new'), join(allowed, 'direct'));
    symlinkSync('direct', join(allowed, 'chained'));
    symlinkSync('../secret/new', join(allowed, 'relative'));
    symlinkSync('here', join(allowed, 'inside'));
    symlinkSync('loop', join(allowed, 'loop'));

    for (const name of ['direct', 'chained', 'relative']) {
      expect(await isPathAllowed(join(allowed, name), [allowed])).toBe(false);
    }
    expect(await isPathAllowed(join(allowed, 'inside'), [allowed])).toBe(true);
    expect(await isPathAllowed(join(allowed, 'loop'), [allowed])).toBe(true);
  });

  it('climbs out of where a link leads, not out of the folder it is in', async () => {
    const { root, allowed, secret } = sandbox();
    mkdirSync(join(secret, 'deep'));
    mkdirSync(join(allowed, 'deep'));
    symlinkSync(join(secret, 'deep'), join(allowed, 'link'));
    symlinkSync(join(allowed, 'deep'), join(root, 'back'));

    expect(await isPathAllowed(`${allowed}/link/../key`, [allowed])).toBe(false);
    expect(await isPathAllowed(`${allowed}/link/../new`, [allowed])).toBe(false);
    expect(await isPathAllowed(`${allowed}/deep/../new`, [allowed])).toBe(true);
    expect(await isPathAllowed(`${root}/back/../new`, [allowed])).toBe(true);
    for (const path of ['link', 'link/../key', 'link/../new', 'deep/../new', 'none/x']) {
      expect(resolveRealSync(`${allowed}/${path}`)).toBe(await resolveReal(`${allowed}/${path}`));
    }
  });

  it('follows the roots themselves, and takes a path inside any of them', async () => {
    const { root, allowed, secret } = sandbox();
    symlinkSync(allowed, join(root, 'alias'));

    expect(await isPathAllowed(join(allowed, 'a.txt'), [join(root, 'alias')])).toBe(true);
    expect(await isPathAllowed(join(root, 'alias', 'a.txt'), [allowed])).toBe(true);
    expect(await isPathAllowed(join(secret, 'key'), [allowed, secret])).toBe(true);
    expect(await isPathAllowed(join(secret, 'key'), ['/'])).toBe(true);
    expect(await isPathAllowed(join(secret, 'key'), [])).toBe(false);
  });
});

describe('restrictFileTools', () => {
  const ctx = { agentId: 'a', runId: 'r', signal: new AbortController().signal } as ToolContext;

  function fakeTool(): Tool {
    return {
      name: 'file_read',
      description: 'Read a file.',
      parameters: z.object({ path: z.string() }),
      execute: vi.fn().mockResolvedValue({ content: 'ok' }),
      toJSON: () => ({
        name: 'file_read',
        description: '',
        parameters: { type: 'object', properties: {} },
      }),
    } as unknown as Tool;
  }

  it('blocks access outside of the allowed roots', async () => {
    const { allowed, secret } = sandbox();
    const original = fakeTool();
    const [guarded] = restrictFileTools([original], [allowed]);

    const denied = (await guarded.execute({ path: join(secret, 'key') }, ctx)) as {
      error?: string;
    };
    expect(denied.error).toContain('Access denied');
    expect(original.execute).not.toHaveBeenCalled();

    const ok = await guarded.execute({ path: join(allowed, 'x') }, ctx);
    expect(ok).toEqual({ content: 'ok' });
    expect(guarded.name).toBe('file_read');
    expect(guarded.description).toContain(allowed);
  });

  it('resolves relative paths against the base and hands the tool an absolute one', async () => {
    const { allowed } = sandbox();
    const original = fakeTool();
    const [guarded] = restrictFileTools([original], [allowed], { base: allowed });

    await guarded.execute({ path: 'notes/today.md' }, ctx);
    expect(original.execute).toHaveBeenCalledWith(
      { path: join(allowed, 'notes', 'today.md') },
      ctx
    );

    const escaped = (await guarded.execute({ path: '../secret/key' }, ctx)) as { error?: string };
    expect(escaped.error).toContain('Access denied: ../secret/key');
  });

  it('keeps the approval, timeout and result limit of a tool and can require approval for more', () => {
    const { allowed } = sandbox();
    const writer = {
      ...fakeTool(),
      name: 'file_write',
      sideEffects: ['filesystem'],
      timeout: 5_000,
      maxResultLength: 2_000,
    } as Tool;
    const reader = { ...fakeTool(), requiresApproval: true } as Tool;

    const [guardedWriter, guardedReader, plain] = restrictFileTools(
      [writer, reader, fakeTool()],
      [allowed],
      {
        requireApproval: (tool) => tool.sideEffects?.includes('filesystem') ?? false,
      }
    );

    expect(guardedWriter.requiresApproval).toBe(true);
    expect(guardedWriter.timeout).toBe(5_000);
    expect(guardedWriter.maxResultLength).toBe(2_000);
    expect(guardedReader.maxResultLength).toBeUndefined();
    expect(guardedWriter.sideEffects).toEqual(['filesystem']);
    expect(guardedReader.requiresApproval).toBe(true);
    expect(plain.requiresApproval).toBeUndefined();
  });

  it('refuses a call without a path', async () => {
    const { allowed } = sandbox();
    const [guarded] = restrictFileTools([fakeTool()], [allowed]);
    for (const args of [{}, { path: 5 }, null, ['a']]) {
      expect(await guarded.execute(args, ctx)).toEqual({
        error: 'Access denied: the call has no path',
      });
    }
  });

  it('takes a relative path from the folder of the process without a base', async () => {
    const original = fakeTool();
    const [inside] = restrictFileTools([original], [process.cwd()]);
    await inside.execute({ path: 'package.json' }, ctx);
    expect(original.execute).toHaveBeenCalledWith({ path: 'package.json' }, ctx);

    const [elsewhere] = restrictFileTools([original], [sandbox().allowed]);
    expect(await elsewhere.execute({ path: 'package.json' }, ctx)).toHaveProperty('error');
  });

  it('asks for approval when the tool does for the arguments', () => {
    const picky = {
      ...fakeTool(),
      requiresApproval: ({ path }: { path: string }) => path.endsWith('.sh'),
    } as unknown as Tool;
    const [guarded] = restrictFileTools([picky], [sandbox().allowed]);
    const asks = guarded.requiresApproval as (args: unknown) => boolean;

    expect(asks({ path: 'run.sh' })).toBe(true);
    expect(asks({ path: 'notes.md' })).toBe(false);
    expect(asks('run.sh')).toBe(false);
  });

  it('locks the file the wrapped tool opens', async () => {
    const { allowed } = sandbox();
    const [guarded] = restrictFileTools([fileWrite], [allowed], { base: allowed });
    const own = await fileWrite.lockKeys?.({ path: join(allowed, 'a.txt'), content: '' }, ctx);

    expect(own).toHaveLength(1);
    expect(await guarded.lockKeys?.({ path: 'a.txt' }, ctx)).toEqual(own);
  });

  it('says what a call reaches as the wrapped tool gets it', () => {
    const { allowed } = sandbox();
    const seen: unknown[] = [];
    const runner = {
      ...fakeTool(),
      access: {
        kind: 'command',
        command: (args: unknown) => {
          seen.push(args);
          return 'ls';
        },
        cwd: ({ cwd }: { cwd?: string }) => cwd,
        env: () => ({ A: '1' }),
      },
    } as unknown as Tool;
    const [{ access }] = restrictFileTools([runner], [allowed], { base: allowed });

    expect(access?.command?.({ path: 'a.txt' })).toBe('ls');
    expect(seen).toEqual([{ path: join(allowed, 'a.txt') }]);
    expect(access?.cwd?.({ path: 'a.txt' })).toBe(allowed);
    expect(access?.cwd?.({ path: 'a.txt', cwd: 'sub' })).toBe(join(allowed, 'sub'));
    expect(access?.cwd?.({ path: 'a.txt', cwd: '/srv' })).toBe('/srv');
    expect(access?.env?.({ path: 'a.txt' })).toEqual({ A: '1' });
    expect(access).not.toHaveProperty('paths');
    expect(access).not.toHaveProperty('url');
  });
});
