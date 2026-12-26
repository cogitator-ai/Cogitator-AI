import { describe, it, expect, afterEach } from 'vitest';
import { loadJsonl } from '../datasets/jsonl-loader';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let tmpDir: string;

function createTmpDir(): string {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-test-'));
  return tmpDir;
}

function writeTmpFile(name: string, content: string): string {
  const filePath = path.join(createTmpDir(), name);
  fs.writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

afterEach(() => {
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

describe('loadJsonl', () => {
  it('reads one case per line with all its fields, past empty lines and a byte order mark', async () => {
    const full = {
      input: 'test',
      expected: 'result',
      metadata: { difficulty: 'hard' },
      context: { topic: 'math' },
      turns: ['more'],
    };
    const filePath = writeTmpFile(
      'valid.jsonl',
      `\uFEFF${JSON.stringify(full)}\r\n\n   \n{"input": "second"}\n`
    );

    expect(await loadJsonl(filePath)).toEqual([full, { input: 'second' }]);
  });

  it('throws on invalid JSON with line number', async () => {
    const content = [
      JSON.stringify({ input: 'valid' }),
      '{ broken json',
      JSON.stringify({ input: 'also valid' }),
    ].join('\n');

    const filePath = writeTmpFile('invalid.jsonl', content);

    await expect(loadJsonl(filePath)).rejects.toThrow('Invalid JSON at line 2: { broken json');
  });

  it('throws on non-existent file', async () => {
    await expect(loadJsonl('/tmp/does-not-exist-abc123.jsonl')).rejects.toThrow('ENOENT');
  });

  it('names the line of a case the case schema refuses', async () => {
    const filePath = writeTmpFile(
      'bad.jsonl',
      ['{"input": "fine"}', '', '{"input": 5, "expected": "x"}'].join('\n')
    );

    await expect(loadJsonl(filePath)).rejects.toThrow('Invalid case at line 3: input');
  });
});
