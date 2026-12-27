import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ErrorCode } from '@cogitator-ai/types';
import {
  archiveRootOf,
  MAX_ARCHIVE_ENTRIES,
  MAX_UNPACKED_BYTES,
  unzip,
} from '../plugins/install/zip';
import { zipOf, zipOfFiles } from './helpers/plugin-zip';

describe('plugin archives', () => {
  let base: string;
  let target: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'cog-archive-'));
    target = join(base, 'inside', 'target');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('unpacks folders, stored and deflated files, and keeps which files run', async () => {
    const text = 'echo hi\n'.repeat(200);
    const written = await unzip(
      zipOf([
        { name: 'kit/', mode: 0o040755 },
        { name: 'kit/empty/', mode: 0o040755 },
        { name: 'kit/plain.md', data: 'Plain.' },
        {
          name: 'kit/bin/run.sh',
          data: deflateRawSync(text),
          method: 8,
          size: text.length,
          mode: 0o100755,
        },
        { name: 'kit/nothing', data: deflateRawSync(''), method: 8, size: 0 },
      ]),
      target
    );
    expect(written).toEqual(['kit/plain.md', 'kit/bin/run.sh', 'kit/nothing']);
    expect(readFileSync(join(target, 'kit', 'plain.md'), 'utf8')).toBe('Plain.');
    expect(readFileSync(join(target, 'kit', 'bin', 'run.sh'), 'utf8')).toBe(text);
    expect(readFileSync(join(target, 'kit', 'nothing'), 'utf8')).toBe('');
    expect(statSync(join(target, 'kit', 'empty')).isDirectory()).toBe(true);
    expect(statSync(join(target, 'kit', 'plain.md')).mode & 0o111).toBe(0);
    expect(statSync(join(target, 'kit', 'bin', 'run.sh')).mode & 0o100).toBe(0o100);
  });

  it.each([
    ['..', /leaves the folder/],
    ['../escaped.txt', /leaves the folder/],
    ['../escaped/', /leaves the folder/],
    ['a/../../escaped.txt', /leaves the folder/],
    ['/escaped.txt', /is absolute/],
    ['C:/escaped.txt', /is absolute/],
    ['..\\escaped.txt', /has a bad name/],
    ['escaped.txt\0.md', /has a bad name/],
  ])('refuses the entry %j and writes nothing', async (name, message) => {
    await expect(unzip(zipOf([{ name, data: 'x' }]), target)).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_INSTALL_FAILED,
      message: expect.stringMatching(message),
    });
    expect(readdirSync(join(base, 'inside'))).toEqual(['target']);
    expect(readdirSync(target)).toEqual([]);
  });

  it('refuses a symbolic link, so no later entry is written through it', async () => {
    const archive = zipOf([
      { name: 'out', data: base, mode: 0o120777 },
      { name: 'out/escaped.txt', data: 'x' },
    ]);
    await expect(unzip(archive, target)).rejects.toThrow(/out is a symbolic link/);
    expect(existsSync(join(base, 'escaped.txt'))).toBe(false);
  });

  it.each([
    ['a file that claims less than it inflates to', 10, /does not inflate/],
    ['a file that claims more than it inflates to', 5000, /has the wrong size/],
  ])('refuses %s', async (_name, size, message) => {
    const archive = zipOf([
      { name: 'bomb', data: deflateRawSync('x'.repeat(1000)), method: 8, size },
    ]);
    await expect(unzip(archive, target)).rejects.toThrow(message);
    expect(existsSync(join(target, 'bomb'))).toBe(false);
  });

  it('stops at the entry that takes the total over the size limit, before unpacking it', async () => {
    const archive = zipOf([
      { name: 'first', data: 'ab' },
      { name: 'second', data: 'x', size: MAX_UNPACKED_BYTES - 1 },
    ]);
    await expect(unzip(archive, target)).rejects.toThrow(/unpacks to more than/);
    const fits = zipOf([{ name: 'alone', data: 'x', size: MAX_UNPACKED_BYTES }]);
    await expect(unzip(fits, target)).rejects.toThrow(/has the wrong size/);
  });

  const patched = (archive: Buffer, change: (copy: Buffer) => void): Buffer => {
    const copy = Buffer.from(archive);
    change(copy);
    return copy;
  };
  const one = zipOfFiles({ 'a.txt': 'a' });
  const directoryAt = one.readUInt32LE(one.length - 6);

  it.each<[string, Buffer, RegExp]>([
    ['bytes that are no zip', Buffer.from('not a zip, only some words in a file'), /not a zip/],
    ['an empty file', Buffer.alloc(0), /not a zip/],
    ['ZIP64', patched(one, (zip) => zip.writeUInt32LE(0xffffffff, zip.length - 6)), /ZIP64/],
    [
      'too many entries',
      patched(one, (zip) => zip.writeUInt16LE(MAX_ARCHIVE_ENTRIES + 1, zip.length - 12)),
      /more than 20000 entries/,
    ],
    [
      'a directory shorter than its count',
      patched(one, (zip) => zip.writeUInt16LE(2, zip.length - 12)),
      /central directory is damaged/,
    ],
    [
      'a directory outside the file',
      patched(one, (zip) => zip.writeUInt32LE(zip.length, zip.length - 6)),
      /central directory is damaged/,
    ],
    [
      'an entry outside the file',
      patched(one, (zip) => zip.writeUInt32LE(zip.length, directoryAt + 42)),
      /a\.txt is damaged/,
    ],
    [
      'an entry with no header where it should be',
      patched(one, (zip) => zip.writeUInt32LE(3, directoryAt + 42)),
      /a\.txt is damaged/,
    ],
    ['an encrypted entry', zipOf([{ name: 'a', data: 'a', flags: 1 }]), /encrypted/],
    ['another compression', zipOf([{ name: 'a', data: 'a', method: 12 }]), /method 12/],
    ['bytes that do not inflate', zipOf([{ name: 'a', data: '\xff', method: 8 }]), /not inflate/],
  ])('refuses %s', async (_name, archive, message) => {
    await expect(unzip(archive, target)).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_INSTALL_FAILED,
      message: expect.stringMatching(message),
    });
  });

  it('finds the end of an archive that has a comment after it', async () => {
    const comment = Buffer.from('made by a build');
    const archive = Buffer.concat([one, comment]);
    archive.writeUInt16LE(comment.length, one.length - 2);
    expect(await unzip(archive, target)).toEqual(['a.txt']);
  });

  it.each([
    ['commands/ alone, a plugin without a manifest', ['commands/hello.md'], ''],
    ['a listed skills/ folder', ['skills/', 'skills/review/SKILL.md'], ''],
    ['the manifest folder alone', ['.claude-plugin/plugin.json'], ''],
    ['two folders', ['kit/a.md', 'other/b.md'], ''],
    ['a lone file', ['README.md'], ''],
    ['one folder around the plugin', ['kit/commands/hello.md'], 'kit'],
    [
      'a wrapping folder named as a component',
      ['skills/.claude-plugin/plugin.json', 'skills/commands/a.md'],
      'skills',
    ],
    ['the same with a manifest of Cogitator', ['hooks/.cogitator-plugin/plugin.json'], 'hooks'],
  ])('takes the root of %s', (_name, written, expected) => {
    expect(archiveRootOf('/unpacked', written)).toBe(join('/unpacked', expected));
  });
});
