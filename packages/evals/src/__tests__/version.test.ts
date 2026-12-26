import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { VERSION } from '../index';

it('VERSION matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as {
    version: string;
  };
  expect(VERSION).toBe(pkg.version);
});
