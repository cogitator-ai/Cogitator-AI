import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export interface WatchTarget {
  /** The folder or file to watch */
  path: string;
  /** How deep below `path` a match can lie, unset when at any depth */
  depth?: number;
  matches: (path: string) => boolean;
}

const GLOB = /[*?[\]{}]/;

function toPosix(path: string): string {
  return path.replace(/\\/g, '/');
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function segmentSource(segment: string): string {
  let source = segment.startsWith('.') ? '' : '(?!\\.)';
  let braces = 0;
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i];
    const set = char === '[' ? /^\[(!?)([^\]]+)\]/.exec(segment.slice(i)) : null;
    if (set) {
      source += `[${set[1] ? '^/' : ''}${set[2].replace(/[\\^[]/g, '\\$&')}]`;
      i += set[0].length - 1;
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else if (char === '{' && segment.includes('}', i)) {
      source += '(?:';
      braces++;
    } else if (char === '}' && braces > 0) {
      source += ')';
      braces--;
    } else if (char === ',' && braces > 0) source += '|';
    else source += escapeRegex(char);
  }
  return source;
}

/**
 * What to watch for `pattern`: the path itself, or for a glob (`*`, `**`, `?`, `[ab]`, `{a,b}`) the
 * folder in front of its first wildcard, with a test for the paths it matches.
 */
export function watchTarget(pattern: string): WatchTarget {
  if (!GLOB.test(pattern) || existsSync(pattern)) return { path: pattern, matches: () => true };

  const segments = toPosix(pattern).split('/');
  const start = segments.findIndex((segment) => GLOB.test(segment));
  const path = segments.slice(0, start).join('/') || (pattern.startsWith('/') ? '/' : '.');
  const rest = segments.slice(start).filter((segment) => segment !== '');
  const source = rest
    .map((segment, index) => {
      const last = index === rest.length - 1;
      if (segment === '**') return last ? '.*' : '(?:[^/]+/)*';
      return segmentSource(segment) + (last ? '' : '/');
    })
    .join('');
  const root = toPosix(resolve(path)).replace(/\/$/, '');
  const expression = new RegExp(`^${escapeRegex(root)}/${source}$`);
  return {
    path,
    ...(rest.includes('**') ? {} : { depth: rest.length - 1 }),
    matches: (found) => expression.test(toPosix(resolve(found))),
  };
}
