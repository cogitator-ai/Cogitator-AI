import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { daemonCommand } from '../commands/daemon.js';
import { isDaemonProcess, isProcessAlive, serializePidRecord } from '../utils/daemon.js';

const DAEMON_SCRIPT = '/opt/cogitator/dist/index.js';

let child: ChildProcess | undefined;
let dir: string | undefined;

afterEach(() => {
  child?.kill('SIGKILL');
  if (dir) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe.skipIf(process.platform === 'win32')(
  'a pid file whose pid went to another program',
  () => {
    it('is not taken for the daemon: stop signals nobody and removes the file', async () => {
      child = spawn(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      await new Promise((resolve) => child?.stdout?.once('data', resolve));
      const pid = child.pid ?? 0;
      expect(isDaemonProcess({ pid, script: 'setInterval' })).toBe(true);
      expect(isDaemonProcess({ pid, script: DAEMON_SCRIPT })).toBe(false);

      dir = mkdtempSync(join(tmpdir(), 'cli-daemon-pid-'));
      mkdirSync(join(dir, '.cogitator'));
      const pidFile = join(dir, '.cogitator', 'daemon.pid');
      writeFileSync(pidFile, serializePidRecord({ pid, script: DAEMON_SCRIPT }));
      vi.spyOn(process, 'cwd').mockReturnValue(dir);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);

      await daemonCommand.parseAsync(['stop'], { from: 'user' });

      expect(isProcessAlive(pid)).toBe(true);
      expect(existsSync(pidFile)).toBe(false);
    });
  }
);
