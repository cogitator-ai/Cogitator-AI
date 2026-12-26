import { join } from 'node:path';
import { loadDotenvFile } from '@cogitator-ai/config';

/** Whether `name` is a variable name every shell and config format takes as it is. */
export function isEnvName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

/**
 * Environment visible to a deployment: the project's `.env` file, overridden by
 * variables already present in the current process.
 */
export function resolveDeployEnv(projectDir: string): NodeJS.ProcessEnv {
  return { ...loadDotenvFile(join(projectDir, '.env')), ...process.env };
}

/** The environment of a command that needs `PATH` and the like, with `given` over it when it is set. */
export function commandEnv(
  projectDir: string,
  given: NodeJS.ProcessEnv | undefined
): NodeJS.ProcessEnv {
  return given ? { ...process.env, ...given } : resolveDeployEnv(projectDir);
}

export function sanitizeName(value: string, fallback = 'cogitator-app'): string {
  const cleaned = value
    .toLowerCase()
    .replace(/^@[^/]+\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 63)
    .replace(/-$/, '');
  return /^[a-z0-9]/.test(cleaned) ? cleaned : fallback;
}
