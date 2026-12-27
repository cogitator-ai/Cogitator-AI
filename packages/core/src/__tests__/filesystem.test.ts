import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileDelete, fileExists, fileList, fileRead, fileWrite } from '../tools/filesystem';
import { createToolContext } from './helpers/tool-context';

const context = createToolContext();
let dir: string;
const at = (...parts: string[]) => join(dir, ...parts);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'file-tools-')));
  writeFileSync(at('test.txt'), 'Hello, World!');
  mkdirSync(at('subdir'));
  writeFileSync(at('subdir', 'nested.txt'), 'Nested file');
  writeFileSync(at('.hidden'), 'Hidden file');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('file_read', () => {
  it('reads text, or bytes as base64', async () => {
    const path = at('test.txt');
    expect(await fileRead.execute({ path }, context)).toEqual({
      content: 'Hello, World!',
      path,
      encoding: 'utf-8',
      size: 13,
    });
    expect(await fileRead.execute({ path, encoding: 'base64' }, context)).toEqual({
      content: Buffer.from('Hello, World!').toString('base64'),
      path,
      encoding: 'base64',
      size: 13,
    });
  });

  it('answers with an error for a missing file and for a folder', async () => {
    expect(await fileRead.execute({ path: at('nope') }, context)).toEqual({
      error: `File not found: ${at('nope')}`,
      path: at('nope'),
    });
    expect(await fileRead.execute({ path: dir }, context)).toMatchObject({
      error: expect.stringContaining('EISDIR'),
    });
  });
});

describe('file_write', () => {
  it('writes text and makes the folders above it, unless told not to', async () => {
    const path = at('new', 'deep', 'file.txt');
    expect(
      await fileWrite.execute({ path, content: 'text', createDirs: false }, context)
    ).toMatchObject({ error: expect.stringContaining('ENOENT') });
    expect(existsSync(at('new'))).toBe(false);
    expect(await fileWrite.execute({ path, content: 'text' }, context)).toEqual({
      success: true,
      path,
      size: 4,
    });
    expect(readFileSync(path, 'utf8')).toBe('text');
  });

  it('writes the bytes a base64 content stands for', async () => {
    const bytes = Buffer.from([0x00, 0x01, 0x02, 0xff]);
    const path = at('binary.bin');
    expect(
      await fileWrite.execute(
        { path, content: bytes.toString('base64'), encoding: 'base64' },
        context
      )
    ).toMatchObject({ success: true, size: 4 });
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });
});

describe('file_list', () => {
  const list = async (args: Omit<Parameters<typeof fileList.execute>[0], 'path'>) => {
    const listed = await fileList.execute({ path: dir, ...args }, context);
    if (!('entries' in listed)) throw new Error(listed.error);
    return listed.entries?.map((entry) => [entry.path.slice(dir.length + 1), entry.type]).sort();
  };

  it('lists a folder without what is hidden or deeper, unless asked for them', async () => {
    expect(await list({})).toEqual([
      ['subdir', 'directory'],
      ['test.txt', 'file'],
    ]);
    expect(await list({ includeHidden: true, recursive: true })).toEqual([
      ['.hidden', 'file'],
      ['subdir', 'directory'],
      ['subdir/nested.txt', 'file'],
      ['test.txt', 'file'],
    ]);
  });

  it('lists a folder with a broken link in it', async () => {
    symlinkSync(at('gone'), at('subdir', 'broken'));

    const { entries } = (await fileList.execute({ path: at('subdir') }, context)) as {
      entries: Array<{ name: string }>;
    };

    expect(entries.map((entry) => entry.name).sort()).toEqual(['broken', 'nested.txt']);
  });

  it('answers with an error for a missing folder and for a file', async () => {
    expect(await fileList.execute({ path: at('nope') }, context)).toMatchObject({
      error: `Directory not found: ${at('nope')}`,
    });
    expect(await fileList.execute({ path: at('test.txt') }, context)).toMatchObject({
      error: `Not a directory: ${at('test.txt')}`,
    });
  });
});

describe('file_exists', () => {
  it('tells a file, a folder and nothing apart', async () => {
    expect(await fileExists.execute({ path: at('test.txt') }, context)).toMatchObject({
      exists: true,
      type: 'file',
      size: 13,
    });
    expect(await fileExists.execute({ path: at('subdir') }, context)).toMatchObject({
      exists: true,
      type: 'directory',
    });
    expect(await fileExists.execute({ path: at('nope') }, context)).toEqual({
      exists: false,
      path: at('nope'),
    });
  });

  it('says a path it cannot check is an error, not a missing file', async () => {
    expect(await fileExists.execute({ path: at('test.txt', 'below') }, context)).toMatchObject({
      error: expect.stringContaining('ENOTDIR'),
    });
  });
});

describe('file_delete', () => {
  it('deletes a file, and a folder with what it holds only when recursive', async () => {
    expect(await fileDelete.execute({ path: at('test.txt') }, context)).toMatchObject({
      success: true,
      type: 'file',
    });
    expect(existsSync(at('test.txt'))).toBe(false);

    expect(await fileDelete.execute({ path: at('subdir') }, context)).toHaveProperty('error');
    expect(existsSync(at('subdir', 'nested.txt'))).toBe(true);
    expect(
      await fileDelete.execute({ path: at('subdir'), recursive: true }, context)
    ).toMatchObject({ success: true, type: 'directory' });
    expect(existsSync(at('subdir'))).toBe(false);
  });

  it('deletes an empty folder and a broken link without being told recursive', async () => {
    mkdirSync(at('empty'));
    symlinkSync(at('gone'), at('broken'));

    expect(await fileDelete.execute({ path: at('empty') }, context)).toMatchObject({
      success: true,
      type: 'directory',
    });
    expect(await fileDelete.execute({ path: at('broken') }, context)).toMatchObject({
      success: true,
      type: 'file',
    });
    expect(readdirSync(dir)).toEqual(['.hidden', 'subdir', 'test.txt']);
  });

  it('deletes a link to a folder and leaves the folder', async () => {
    symlinkSync(at('subdir'), at('link'));
    await fileDelete.execute({ path: at('link'), recursive: true }, context);
    expect(existsSync(at('link'))).toBe(false);
    expect(existsSync(at('subdir', 'nested.txt'))).toBe(true);
  });

  it('answers with an error for a missing path', async () => {
    expect(await fileDelete.execute({ path: at('nope') }, context)).toEqual({
      error: `Path not found: ${at('nope')}`,
      path: at('nope'),
    });
  });
});

it('two spellings of one file share a lock, so writes to it go one after another', async () => {
  symlinkSync(at('subdir'), at('alias'));
  const key = (path: string) => fileWrite.lockKeys?.({ path, content: '' }, context);
  const real = await key(at('subdir', 'new.txt'));
  expect(real).toEqual([`file:${at('subdir', 'new.txt')}`]);
  expect(await key(at('alias', 'new.txt'))).toEqual(real);
  expect(await fileDelete.lockKeys?.({ path: at('alias', 'new.txt') }, context)).toEqual(real);
});
