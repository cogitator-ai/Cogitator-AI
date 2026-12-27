import type { WorkspaceExecResult } from '@cogitator-ai/types';
import { vi } from 'vitest';
import type { LocalWorkspace } from '../../workspace/local-workspace';

/** A command of `workspace` known to be running, and what ends it */
export async function commandRunning(
  workspace: LocalWorkspace
): Promise<{ stop: () => Promise<void> }> {
  const controller = new AbortController();
  let ended: Promise<unknown> = Promise.resolve();
  await new Promise<void>((resolve, reject) => {
    ended = workspace
      .exec('echo go; exec sleep 60', { signal: controller.signal, onStdout: () => resolve() })
      .catch(reject);
  });
  return {
    stop: async () => {
      controller.abort();
      await ended;
    },
  };
}

/**
 * What `command` gives when its time runs out. The clock moves only once the command printed
 * something, so what it did before that is done however slow the machine is
 */
export async function timedOut(
  workspace: LocalWorkspace,
  command: string
): Promise<WorkspaceExecResult> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const timeout = 60_000;
    return await workspace.exec(command, {
      timeout,
      onStdout: () => {
        vi.advanceTimersByTime(timeout);
        vi.useRealTimers();
      },
    });
  } finally {
    vi.useRealTimers();
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
