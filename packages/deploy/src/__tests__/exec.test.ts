import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { run, isCommandAvailable } from '../utils/exec';

const NODE = process.execPath;

describe('run', () => {
  it('reports a failed command with what it wrote to stderr', () => {
    const result = run(NODE, ['-e', "process.stderr.write('oops'); process.exit(1)"]);
    expect(result).toEqual({ success: false, output: '', error: 'oops' });
  });

  it('feeds stdin and returns the trimmed output', () => {
    const result = run(NODE, ['-e', "process.stdin.on('data', d => process.stdout.write(d))"], {
      input: 'hello from stdin\n',
    });
    expect(result).toEqual({ success: true, output: 'hello from stdin' });
  });

  it('passes arguments verbatim without shell interpretation', () => {
    const tricky = 'a b; echo pwned $(whoami) "q"';
    const result = run(NODE, ['-e', 'process.stdout.write(process.argv[1])', tricky]);
    expect(result.output).toBe(tricky);
  });

  it('returns failure when a command times out', () => {
    expect(run(NODE, ['-e', 'setTimeout(() => {}, 1000)'], { timeout: 50 }).success).toBe(false);
  });

  it('returns failure for a missing executable', () => {
    const result = run('definitely-not-a-real-command-xyz', []);
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });
});

describe('isCommandAvailable', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-path-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.skipIf(process.platform === 'win32')('requires an executable file, not a directory', () => {
    mkdirSync(join(dir, 'tool-dir'));
    writeFileSync(join(dir, 'tool-file'), '#!/bin/sh\n');
    writeFileSync(join(dir, 'tool-noexec'), '');
    chmodSync(join(dir, 'tool-file'), 0o755);
    expect(isCommandAvailable('tool-dir', dir)).toBe(false);
    expect(isCommandAvailable('tool-noexec', dir)).toBe(false);
    expect(isCommandAvailable('tool-file', dir)).toBe(true);
  });
});
