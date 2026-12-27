/**
 * Exec tool - execute shell commands
 */

import { exec as execCallback } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { tool } from '../tool';

const execPromise = promisify(execCallback);

/** Most characters of an output the model gets, and most bytes a command may print */
const MAX_SHOWN = 50_000;
const MAX_BUFFER = 10 * 1024 * 1024;

function shownOutput(stdout = '', stderr = '') {
  return {
    stdout: stdout.slice(0, MAX_SHOWN),
    stderr: stderr.slice(0, MAX_SHOWN),
    truncatedStdout: stdout.length > MAX_SHOWN,
    truncatedStderr: stderr.length > MAX_SHOWN,
  };
}

const execParams = z.object({
  command: z.string().describe('The shell command to execute'),
  cwd: z.string().optional().describe('Working directory for the command'),
  timeout: z
    .number()
    .int()
    .min(100)
    .max(300000)
    .optional()
    .describe('Command timeout in milliseconds (default: 30000, max: 300000 = 5 minutes)'),
  env: z.record(z.string(), z.string()).optional().describe('Additional environment variables'),
});

export const exec = tool({
  name: 'exec',
  description:
    'Execute a shell command. Returns stdout, stderr, and exit code. Use with caution - this can modify the system.',
  parameters: execParams,
  sideEffects: ['process', 'filesystem', 'network'],
  requiresApproval: true,
  sandbox: {
    type: 'docker',
    image: 'cogitator/sandbox:base',
    resources: {
      memory: '256MB',
      pidsLimit: 100,
    },
    network: {
      mode: 'none',
    },
    timeout: 30_000,
  },
  access: {
    kind: 'command',
    command: ({ command }) => command,
    cwd: ({ cwd }) => resolvePath(cwd ?? '.'),
    env: ({ env }) => env,
  },
  execute: async ({ command, cwd, timeout = 30000, env = {} }, context) => {
    try {
      if (context.signal.aborted) {
        return {
          error: 'Command aborted',
          command,
        };
      }

      const { stdout, stderr } = await execPromise(command, {
        cwd: cwd === undefined ? undefined : resolvePath(cwd),
        timeout,
        env: { ...process.env, ...env },
        maxBuffer: MAX_BUFFER,
        signal: context.signal,
      });

      return { ...shownOutput(stdout, stderr), exitCode: 0, command };
    } catch (err) {
      const error = err as Error & {
        code?: number | string;
        killed?: boolean;
        stdout?: string;
        stderr?: string;
      };

      if (context.signal.aborted || error.name === 'AbortError' || error.code === 'ABORT_ERR') {
        return {
          error: 'Command aborted',
          command,
        };
      }

      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return {
          error: `Command stopped after printing more than ${MAX_BUFFER / 1024 / 1024} MB`,
          ...shownOutput(error.stdout, error.stderr),
          command,
        };
      }

      if (error.killed) {
        return {
          error: `Command timed out after ${timeout.toString()}ms`,
          command,
          timeout,
        };
      }

      if (error.stdout !== undefined || error.stderr !== undefined) {
        return {
          ...shownOutput(error.stdout, error.stderr),
          exitCode: typeof error.code === 'number' ? error.code : 1,
          command,
        };
      }

      return {
        error: error.message,
        command,
      };
    }
  },
});
