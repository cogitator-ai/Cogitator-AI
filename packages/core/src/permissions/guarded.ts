/**
 * The files of a workspace `acceptEdits` does not edit without asking: what Cogitator, Claude
 * Code, git, a shell or an editor runs or reads its configuration from. An agent that writes its
 * own allow rule or a git hook there would run any command it likes later
 */

import { relative, sep } from 'node:path';
import { foldPath } from './paths';

/** Directories guarded with everything in them, wherever they are in the workspace */
const DIRECTORIES = new Set(['.git', '.claude', '.cogitator', '.vscode', '.idea']);

const FILES = new Set([
  '.mcp.json',
  '.gitconfig',
  '.gitmodules',
  '.ripgreprc',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.profile',
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.zlogout',
  '.kshrc',
  '.cshrc',
  '.tcshrc',
]);

/** Whether `path` is such a file. Directories above `root`, both absolute, do not count */
export function isGuardedFile(path: string, root: string, ignoreCase: boolean): boolean {
  const names = relative(root, path)
    .split(sep)
    .map((name) => foldPath(name, ignoreCase));
  return names.some((name) => DIRECTORIES.has(name)) || FILES.has(names[names.length - 1]);
}
