import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  BUNDLE_MARKER,
  buildLaunchdPlist,
  buildSystemdUnit,
  escapeXml,
  isCogitatorBundle,
  isProcessAlive,
  parsePidRecord,
  quoteSystemdArg,
  resolveDaemonLaunch,
  serializePidRecord,
} from '../utils/daemon.js';

const NODE = '/usr/bin/node';
const CLI = '/opt/cogitator/dist/index.js';

describe('resolveDaemonLaunch', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'cli-daemon-'));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  const launch = (config?: string) =>
    resolveDaemonLaunch({ cwd, nodePath: NODE, cliEntry: CLI, config });

  it('runs a cogitator bundle directly with node', () => {
    mkdirSync(join(cwd, 'dist'));
    writeFileSync(
      join(cwd, 'dist/cogitator.mjs'),
      `#!/usr/bin/env node\nimport { createRequire as ${BUNDLE_MARKER} } from "module";`
    );
    writeFileSync(join(cwd, 'cogitator.yml'), 'name: x');
    expect(launch()).toMatchObject({
      command: NODE,
      args: [join(cwd, 'dist/cogitator.mjs')],
      kind: 'bundle',
    });
  });

  it('starts legacy bundles (no marker) through the assistant command', () => {
    mkdirSync(join(cwd, 'dist'));
    writeFileSync(join(cwd, 'dist/cogitator.mjs'), 'export const gateway = {};');
    expect(launch().args).toEqual([
      CLI,
      'assistant',
      '--quiet',
      '--config',
      join(cwd, 'dist/cogitator.mjs'),
    ]);
  });

  it('runs cogitator.yml through "cogitator up"', () => {
    writeFileSync(join(cwd, 'cogitator.yml'), 'name: x');
    expect(launch()).toMatchObject({
      args: [CLI, 'up', '--config', join(cwd, 'cogitator.yml')],
      kind: 'assistant',
    });
  });

  it('runs src/gateway.ts through "cogitator assistant" instead of plain node', () => {
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src/gateway.ts'), 'export const gateway = {};');
    expect(launch()).toMatchObject({
      args: [CLI, 'assistant', '--quiet', '--config', join(cwd, 'src/gateway.ts')],
      kind: 'gateway',
    });
  });

  it('honours an explicit config path', () => {
    writeFileSync(join(cwd, 'custom.yaml'), 'name: x');
    expect(launch('custom.yaml').args).toEqual([CLI, 'up', '--config', join(cwd, 'custom.yaml')]);
  });

  it('throws when nothing can be run', () => {
    expect(() => launch()).toThrow('Nothing to run');
    expect(() => launch('missing.ts')).toThrow('Config not found');
  });
});

describe('isCogitatorBundle', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-bundle-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('detects the build banner and ignores other files', () => {
    writeFileSync(join(dir, 'a.mjs'), `const require = ${BUNDLE_MARKER}(import.meta.url);`);
    writeFileSync(join(dir, 'b.mjs'), 'console.log(1)');
    writeFileSync(join(dir, 'c.ts'), BUNDLE_MARKER);
    expect(isCogitatorBundle(join(dir, 'a.mjs'))).toBe(true);
    expect(isCogitatorBundle(join(dir, 'b.mjs'))).toBe(false);
    expect(isCogitatorBundle(join(dir, 'c.ts'))).toBe(false);
  });
});

describe('pid records', () => {
  it('parses legacy plain pids and JSON records', () => {
    expect(parsePidRecord('1234\n')).toEqual({ pid: 1234 });
    expect(parsePidRecord(serializePidRecord({ pid: 42, script: '/a b/c.js' }))).toEqual({
      pid: 42,
      script: '/a b/c.js',
    });
  });

  it.each(['', 'abc', '0', 'null', '[]', '{}', '{"pid":-1}', '{"pid":"1"}', '{"pid":1.5}'])(
    'never signals a process for the record %j',
    (content) => {
      expect(parsePidRecord(content)).toBeNull();
    }
  );

  it('keeps only the fields of a record it can trust', () => {
    expect(
      parsePidRecord('{"pid":42,"script":7,"config":1,"bridge":"no","bridgeHome":false}')
    ).toEqual({
      pid: 42,
    });
  });

  it('treats a non-existent pid as not running', () => {
    expect(isProcessAlive(2 ** 22 + 12345)).toBe(false);
  });
});

describe('service definitions', () => {
  const definition = {
    launch: {
      command: NODE,
      args: [CLI, 'up', '--config', '/home/me/My Bot & Co/cogitator.yml'],
      description: '',
      kind: 'assistant' as const,
    },
    cwd: '/home/me/My Bot & Co',
    logFile: '/home/me/My Bot & Co/.cogitator/daemon.log',
    path: '/usr/local/bin:/usr/bin',
  };

  it('escapes XML special characters in the launchd plist', () => {
    const plist = buildLaunchdPlist(definition);
    expect(plist).toContain('<string>/home/me/My Bot &amp; Co</string>');
    expect(plist).toContain(`<string>${CLI}</string>`);
    expect(plist).toContain('<key>PATH</key>');
    expect(plist).not.toContain('& Co');
    expect(escapeXml(`<a href="x">'`)).toBe('&lt;a href=&quot;x&quot;&gt;&apos;');
  });

  it('builds a user systemd unit with quoted arguments', () => {
    const unit = buildSystemdUnit(definition);
    expect(unit).toContain('WantedBy=default.target');
    expect(unit).not.toContain('multi-user.target');
    expect(unit).toContain(
      `ExecStart=${NODE} ${CLI} up --config "/home/me/My Bot & Co/cogitator.yml"`
    );
    expect(unit).toMatch(/^WorkingDirectory=\/home\/me\/My Bot & Co$/m);
    expect(unit).toContain('Environment=PATH=/usr/local/bin:/usr/bin');
  });

  it('takes the folder of the bridge into the service, which does not see the shell', () => {
    const moved = { ...definition, bridge: true, bridgeHome: '/home/me/My Bot & Co/bridge' };

    expect(buildLaunchdPlist(moved)).toContain(
      '<key>COGITATOR_BRIDGE_HOME</key>\n    <string>/home/me/My Bot &amp; Co/bridge</string>'
    );
    expect(buildSystemdUnit(moved)).toContain(
      'Environment="COGITATOR_BRIDGE_HOME=/home/me/My Bot & Co/bridge"'
    );
    expect(buildSystemdUnit({ ...definition, bridgeHome: '/x' })).not.toContain(
      'COGITATOR_BRIDGE_HOME'
    );
  });

  it('remembers that the daemon hosts the bridge, so a restart hosts it again', () => {
    const kept = { pid: 42, script: '/a.js', bridge: true, bridgeHome: '/srv/bridge' };
    expect(parsePidRecord(serializePidRecord(kept))).toEqual(kept);
    const record = parsePidRecord(serializePidRecord({ pid: 42, script: '/a.js', bridge: true }));
    expect(record).toEqual({ pid: 42, script: '/a.js', bridge: true });
    expect(parsePidRecord(serializePidRecord({ pid: 42, script: '/a.js' }))).toEqual({
      pid: 42,
      script: '/a.js',
    });
  });

  it('tells the service to host the bridge dispatcher only when asked', () => {
    expect(buildLaunchdPlist(definition)).not.toContain('COGITATOR_BRIDGE_HOST');
    expect(buildSystemdUnit(definition)).not.toContain('COGITATOR_BRIDGE_HOST');

    const withBridge = { ...definition, bridge: true };
    expect(buildLaunchdPlist(withBridge)).toContain(
      '<key>COGITATOR_BRIDGE_HOST</key>\n    <string>1</string>'
    );
    expect(buildSystemdUnit(withBridge)).toContain('Environment=COGITATOR_BRIDGE_HOST=1\n');
  });

  it('escapes percent signs for systemd specifiers', () => {
    expect(quoteSystemdArg('100%')).toBe('"100%%"');
    expect(quoteSystemdArg('/plain/path')).toBe('/plain/path');
  });
});
