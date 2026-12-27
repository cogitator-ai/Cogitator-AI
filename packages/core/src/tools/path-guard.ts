import { readlinkSync, realpathSync } from 'node:fs';
import { readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import type { Tool, ToolAccess, ToolContext } from '@cogitator-ai/types';
import { executionFieldsOf, tool } from '../tool';

/** Most symlinks followed on the way to one path, as the system allows before it gives up */
const MAX_LINKS = 40;

/**
 * `path` from `base` unless absolute, its `..` kept: the system goes through a symlink before it
 * climbs, so `link/../key` is next to what `link` leads to and not next to `link`. Windows takes
 * `..` out of the text first, and so does this there
 */
export function absoluteFrom(path: string, base: string = process.cwd()): string {
  if (process.platform === 'win32') return resolve(base, path);
  return isAbsolute(path) ? path : `${base}/${path}`;
}

type Lookup = { read: 'realpath' | 'readlink'; path: string };

/** The steps of {@link resolveReal}: yields what to look up, and gets it or undefined */
function* followLinks(path: string): Generator<Lookup, string, string | undefined> {
  const absolute = absoluteFrom(path);
  const existing = yield { read: 'realpath', path: absolute };
  if (existing !== undefined) return existing;
  const { root } = parse(absolute);
  let current = root;
  let links = 0;
  const rest = absolute.slice(root.length).split(sep);
  while (rest.length > 0) {
    const name = rest.shift();
    if (!name || name === '.') continue;
    if (name === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, name);
    const target = links < MAX_LINKS ? yield { read: 'readlink', path: next } : undefined;
    if (target === undefined) {
      current = next;
      continue;
    }
    links++;
    if (isAbsolute(target)) current = parse(target).root;
    rest.unshift(...target.split(sep));
  }
  const missing: string[] = [];
  for (let parent = current; ; parent = dirname(parent)) {
    const real = yield { read: 'realpath', path: parent };
    if (real !== undefined) return join(real, ...missing);
    if (dirname(parent) === parent) return current;
    missing.unshift(basename(parent));
  }
}

/**
 * `path` made absolute with every symlink followed as the system follows it, also for a file that
 * does not exist yet: the real path of its nearest existing parent, with the rest appended. A
 * symlink to a missing file counts as that file, which a write through it creates.
 */
export async function resolveReal(path: string): Promise<string> {
  const steps = followLinks(path);
  let step = steps.next();
  while (!step.done) {
    const { read, path: at } = step.value;
    const found = await (read === 'realpath' ? realpath(at) : readlink(at)).catch(() => undefined);
    step = steps.next(found);
  }
  return step.value;
}

/** {@link resolveReal} without waiting. */
export function resolveRealSync(path: string): string {
  const steps = followLinks(path);
  let step = steps.next();
  while (!step.done) {
    const { read, path: at } = step.value;
    let found: string | undefined;
    try {
      found = read === 'realpath' ? realpathSync.native(at) : readlinkSync(at);
    } catch {
      found = undefined;
    }
    step = steps.next(found);
  }
  return step.value;
}

/**
 * The lock key of a file, for a tool's `lockKeys`: `file:` and its real path, so two calls that
 * write one file through different paths or a symlink still go one after another.
 */
export async function fileLockKey(path: string): Promise<string> {
  return `file:${await resolveReal(path)}`;
}

function isWithin(root: string, target: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(prefix);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether `path` lies inside one of `roots` once symlinks are followed, so a
 * link inside a root that points outside of it does not count as inside.
 */
export async function isPathAllowed(path: string, roots: readonly string[]): Promise<boolean> {
  const target = await resolveReal(path);
  for (const root of roots) {
    if (isWithin(await resolveReal(root), target)) return true;
  }
  return false;
}

/** The approval of a wrapped tool: required when asked for, else whatever the original asks. */
function approvalOf(
  original: Tool,
  required: boolean
): boolean | ((params: unknown) => boolean) | undefined {
  if (required) return true;
  const own = original.requiresApproval;
  if (typeof own === 'function') return (params) => isRecord(params) && own(params);
  return own;
}

/**
 * The access of a wrapped tool for the arguments the wrapper takes: the original's, given the
 * arguments as the wrapper passes them on, its paths relative to `base`
 */
function rebased(
  access: ToolAccess,
  withPath: (params: unknown) => unknown,
  base: string | undefined
): ToolAccess {
  const absolute = (path: string) => (base && !isAbsolute(path) ? resolve(base, path) : path);
  return {
    kind: access.kind,
    ...(access.paths && {
      paths: (params: unknown) => (access.paths?.(withPath(params)) ?? []).map(absolute),
    }),
    ...(access.subtree && {
      subtree: (params: unknown) => access.subtree?.(withPath(params)) === true,
    }),
    ...(access.command && { command: (params: unknown) => access.command?.(withPath(params)) }),
    ...(access.cwd && {
      cwd: (params: unknown) => {
        const cwd = access.cwd?.(withPath(params));
        return cwd === undefined ? base : absolute(cwd);
      },
    }),
    ...(access.env && { env: (params: unknown) => access.env?.(withPath(params)) }),
    ...(access.url && { url: (params: unknown) => access.url?.(withPath(params)) }),
    ...(access.agent !== undefined && { agent: access.agent }),
  };
}

export interface RestrictFileToolsOptions {
  /**
   * The directory relative paths are resolved against, and the path the
   * wrapped tool receives is made absolute. Without it, relative paths are
   * resolved against the working directory of the process.
   */
  base?: string;
  /**
   * Which tools must be approved before they run, on top of the tools that
   * require approval themselves, for example the ones that write.
   */
  requireApproval?: (tool: Tool) => boolean;
}

/**
 * File tools that only reach paths inside `roots`: each wrapped tool checks the
 * `path` argument and answers with an error instead of running when it points
 * elsewhere. The wrapper keeps the original's side effects, approval and
 * timeout.
 */
export function restrictFileTools(
  tools: readonly Tool[],
  roots: readonly string[],
  options: RestrictFileToolsOptions = {}
): Tool[] {
  const allowedList = roots.join(', ');
  const base = options.base ? resolve(options.base) : undefined;

  return tools.map((original) => {
    const approval = approvalOf(original, options.requireApproval?.(original) ?? false);
    const withPath = (params: unknown): unknown => {
      if (!isRecord(params) || typeof params.path !== 'string') return params;
      return base && !isAbsolute(params.path)
        ? { ...params, path: resolve(base, params.path) }
        : params;
    };
    const fields = executionFieldsOf(original);
    const ownLockKeys = fields.lockKeys;
    const wrapped = tool({
      name: original.name,
      description: `${original.description} Only paths inside: ${allowedList}${base ? `, relative to ${base}` : ''}.`,
      parameters: original.parameters,
      ...(original.category && { category: original.category }),
      ...(original.tags && { tags: original.tags }),
      ...(original.sideEffects && { sideEffects: original.sideEffects }),
      ...(approval !== undefined && { requiresApproval: approval }),
      ...(original.timeout !== undefined && { timeout: original.timeout }),
      ...(original.maxResultLength !== undefined && {
        maxResultLength: original.maxResultLength,
      }),
      ...(original.deferred && { deferred: true }),
      execute: async (params: unknown, context: ToolContext) => {
        const given = isRecord(params) && typeof params.path === 'string' ? params.path : null;
        if (given === null) {
          return { error: 'Access denied: the call has no path' };
        }
        const path = base && !isAbsolute(given) ? resolve(base, given) : given;
        if (!(await isPathAllowed(path, roots))) {
          return {
            error: `Access denied: ${given} is outside the allowed paths (${allowedList})`,
          };
        }
        return original.execute(isRecord(params) ? { ...params, path } : params, context);
      },
    });
    return {
      ...wrapped,
      ...fields,
      ...(ownLockKeys && {
        lockKeys: (params: unknown, context: ToolContext) => ownLockKeys(withPath(params), context),
      }),
      ...(fields.access && { access: rebased(fields.access, withPath, base) }),
    };
  });
}
