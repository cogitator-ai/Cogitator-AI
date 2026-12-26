import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveDeployEnv, sanitizeName } from '../utils/env';

afterEach(() => vi.unstubAllEnvs());

describe('resolveDeployEnv', () => {
  it('lets the process environment win over the .env file of the project', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-env-'));
    try {
      writeFileSync(join(dir, '.env'), 'DEPLOY_TEST_A=file\nDEPLOY_TEST_B=file\n');
      vi.stubEnv('DEPLOY_TEST_A', 'process');
      expect(resolveDeployEnv(dir)).toMatchObject({
        DEPLOY_TEST_A: 'process',
        DEPLOY_TEST_B: 'file',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sanitizeName', () => {
  it.each([
    ['@acme/My Agent!', 'my-agent'],
    ['--privileged', 'privileged'],
    [`${'a'.repeat(62)}-b`, 'a'.repeat(62)],
    ['@@@', 'cogitator-app'],
    ['', 'cogitator-app'],
  ])('names %j as %s, which Docker and Fly accept', (value, expected) => {
    expect(sanitizeName(value)).toBe(expected);
  });
});
