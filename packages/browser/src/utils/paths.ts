import { isAbsolute, relative, sep } from 'node:path';

/** Whether `path` is `folder` or inside it. Both absolute, with their links followed. */
export function isWithin(folder: string, path: string): boolean {
  const rest = relative(folder, path);
  return rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}
