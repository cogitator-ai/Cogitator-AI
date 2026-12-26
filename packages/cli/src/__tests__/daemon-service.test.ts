import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { execFileSyncMock, home } = vi.hoisted(() => ({
  execFileSyncMock: vi.fn((_command: string, _args: string[]) => ''),
  home: { path: '' },
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: execFileSyncMock,
}));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => home.path,
}));

import { daemonCommand } from '../commands/daemon.js';
import { CommandError } from '../utils/cli.js';

let project: string;
const platform = Object.getOwnPropertyDescriptor(process, 'platform');

function on(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...platform, value });
}

const commands = () =>
  execFileSyncMock.mock.calls.map(([command, args]) => [command, ...args].join(' '));

async function daemon(...args: string[]): Promise<void> {
  await daemonCommand.parseAsync(args, { from: 'user' });
}

beforeEach(() => {
  home.path = realpathSync(mkdtempSync(join(tmpdir(), 'cli-service-home-')));
  project = join(home.path, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'cogitator.yml'), 'name: jarvis\n');
  vi.stubEnv('PATH', '/opt/tools/bin');
  vi.stubEnv('COGITATOR_BRIDGE_HOME', undefined);
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  execFileSyncMock.mockReset().mockReturnValue('');
});

afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home.path, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('the daemon as a user service', () => {
  it('is a launchd agent on macOS, replaced by a second install and gone after uninstall', async () => {
    on('darwin');
    const plist = join(home.path, 'Library/LaunchAgents/ai.cogitator.daemon.plist');

    await daemon('install');
    const written = readFileSync(plist, 'utf-8');
    expect(written).toContain(`<string>${join(project, 'cogitator.yml')}</string>`);
    expect(written).toContain('<string>/opt/tools/bin</string>');
    expect(commands()).toEqual([`launchctl load -w ${plist}`]);

    execFileSyncMock.mockClear();
    await daemon('install', '--bridge');
    expect(readFileSync(plist, 'utf-8')).toContain('COGITATOR_BRIDGE_HOST');
    expect(commands()).toEqual([`launchctl unload ${plist}`, `launchctl load -w ${plist}`]);

    execFileSyncMock.mockClear();
    await daemon('uninstall');
    expect(commands()).toEqual([`launchctl unload -w ${plist}`]);
    expect(existsSync(plist)).toBe(false);

    execFileSyncMock.mockClear();
    await daemon('uninstall');
    expect(commands()).toEqual([]);
  });

  it('is a systemd user unit on Linux, enabled on install and disabled before it is removed', async () => {
    on('linux');
    const unit = join(home.path, '.config/systemd/user/cogitator.service');

    await daemon('install');
    expect(readFileSync(unit, 'utf-8')).toContain(`WorkingDirectory=${project}`);
    expect(commands()).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable cogitator',
    ]);

    execFileSyncMock.mockClear();
    await daemon('uninstall');
    expect(commands()).toEqual([
      'systemctl --user disable --now cogitator',
      'systemctl --user daemon-reload',
    ]);
    expect(existsSync(unit)).toBe(false);
  });

  it('is refused on other platforms and without a project to run', async () => {
    on('win32');
    await expect(daemon('install')).rejects.toThrow('Unsupported platform');
    await expect(daemon('uninstall')).rejects.toThrow('Unsupported platform');

    on('linux');
    rmSync(join(project, 'cogitator.yml'));
    await expect(daemon('install')).rejects.toBeInstanceOf(CommandError);
    expect(execFileSyncMock).not.toHaveBeenCalled();
    expect(existsSync(join(home.path, '.config'))).toBe(false);
  });
});
