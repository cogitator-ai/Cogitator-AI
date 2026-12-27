/**
 * Changing a JSON settings file a person also edits: what else it holds, who may read it and a
 * link it may be all stay
 */

import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { resolveReal } from '../tools/path-guard';

const writes = new Map<string, Promise<void>>();

/**
 * Changes the settings file `file` with `change`, creating it when missing. Changes of one file go
 * one after another, each written to a temporary file and moved into place. A file `change` left
 * as it was, or a missing one it put nothing into, is not written
 */
export function updateSettingsFile(
  file: string,
  change: (json: Record<string, unknown>) => void
): Promise<void> {
  const previous = writes.get(file) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => write(file, change));
  writes.set(file, next);
  void next
    .finally(() => {
      if (writes.get(file) === next) writes.delete(file);
    })
    .catch(() => undefined);
  return next;
}

async function write(file: string, change: (json: Record<string, unknown>) => void): Promise<void> {
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${file} does not hold a JSON object`);
    }
    json = { ...parsed };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const before = JSON.stringify(json);
  change(json);
  if (JSON.stringify(json) === before) return;
  const target = await resolveReal(file);
  const mode = (await stat(target).catch(() => undefined))?.mode;
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(json, null, 2)}\n`, {
    encoding: 'utf8',
    ...(mode !== undefined && { mode: mode & 0o600 }),
  });
  if (mode !== undefined) await chmod(temporary, mode & 0o777);
  await rename(temporary, target);
}

/**
 * Why a settings file could not be read, undefined for one that is not there: a file that is there
 * and does not open is worth telling, its rules are missing from a run
 */
export function unreadable(file: string, error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
  return `${file}: could not be read (${error instanceof Error ? error.message : String(error)}), it is ignored`;
}
