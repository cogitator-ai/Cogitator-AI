import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import * as entry from '../server/index';
import * as root from '../index';

describe('@cogitator-ai/mcp/server', () => {
  it('is an entry of the package with the same classes as its root', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')
    ) as { exports: Record<string, { import: string }> };
    expect(manifest.exports['./server'].import).toBe('./dist/server/index.js');
    expect(root).toMatchObject(entry);
  });
});
