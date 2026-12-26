import { describe, it, expect, afterEach } from 'vitest';
import { loadCsv } from '../datasets/csv-loader';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let tmpDir: string;

function createTmpDir(): string {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-test-'));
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

describe('loadCsv', () => {
  it('throws if input column is missing', async () => {
    const content = ['expected,metadata.difficulty', 'Answer 1,easy'].join('\n');

    const filePath = writeTmpFile('no-input.csv', content);

    await expect(loadCsv(filePath)).rejects.toThrow('CSV must have an "input" column');
  });

  it('handles quoted fields', async () => {
    const content = [
      'input,expected',
      '"What is ""hello"" in French?",Bonjour',
      '"A, B, or C?",B',
    ].join('\n');

    const filePath = writeTmpFile('quoted.csv', content);
    const cases = await loadCsv(filePath);

    expect(cases).toHaveLength(2);
    expect(cases[0].input).toBe('What is "hello" in French?');
    expect(cases[1].input).toBe('A, B, or C?');
  });

  it('maps metadata.* and context.* columns, leaving empty and unknown ones out', async () => {
    const content = [
      'input,expected,metadata.source,metadata.level,context.domain,note',
      'Test question,Test answer,manual,easy,general,ignored',
      'No answer,,manual,,,',
      'Short row',
    ].join('\n');

    expect(await loadCsv(writeTmpFile('combined.csv', content))).toEqual([
      {
        input: 'Test question',
        expected: 'Test answer',
        metadata: { source: 'manual', level: 'easy' },
        context: { domain: 'general' },
      },
      {
        input: 'No answer',
        metadata: { source: 'manual', level: '' },
        context: { domain: '' },
      },
      { input: 'Short row' },
    ]);
  });

  it('names the line of a row the case schema refuses, past multi-line fields and blank lines', async () => {
    const rows = ['expected,input', 'ok,"first line', 'second line"', '', 'ok,fine'];

    const loaded = await loadCsv(writeTmpFile('good.csv', rows.join('\n')));
    expect(loaded.map((c) => c.input)).toEqual(['first line\nsecond line', 'fine']);
    await expect(loadCsv(writeTmpFile('bad.csv', [...rows, 'only'].join('\n')))).rejects.toThrow(
      'Invalid case at line 6: input'
    );
  });

  it('loads a CSV of a header alone as no cases', async () => {
    expect(await loadCsv(writeTmpFile('empty.csv', 'input,expected\n'))).toEqual([]);
  });

  it('counts lines across CRLF breaks, a header spanning lines and a byte order mark', async () => {
    const crlf = writeTmpFile('crlf.csv', ['expected,input', 'ok,fine', '', 'only'].join('\r\n'));
    const header = writeTmpFile('header.csv', ['"exp', 'ected",input', 'only'].join('\n'));
    const bom = writeTmpFile('bom.csv', '\uFEFFinput,expected\nhello,hi\n');

    await expect(loadCsv(crlf)).rejects.toThrow('Invalid case at line 4: input');
    await expect(loadCsv(header)).rejects.toThrow('Invalid case at line 3: input');
    expect(await loadCsv(bom)).toEqual([{ input: 'hello', expected: 'hi' }]);
  });

  it('splits on commas only, keeping semicolons in a single column', async () => {
    const file = writeTmpFile('semi.csv', ['input', 'a; b; c', 'd; e; f'].join('\n'));
    expect(await loadCsv(file)).toEqual([{ input: 'a; b; c' }, { input: 'd; e; f' }]);
  });

  it('throws on a quote never closed, naming its line', async () => {
    const file = writeTmpFile(
      'quote.csv',
      ['input,expected', 'ok,fine', '"open,x', 'more,y'].join('\n')
    );
    await expect(loadCsv(file)).rejects.toThrow(/^Invalid CSV at line 3: /);
  });

  it('parses the JSON cells of turns, expectedToolCalls and expectedPassages', async () => {
    const content = [
      'input,turns,expectedToolCalls,expectedPassages',
      `hi,"[""and then?""]","[{""name"":""search"",""arguments"":{""q"":""x""}}]","[""doc:0""]"`,
      'plain,,,',
    ].join('\n');

    const cases = await loadCsv(writeTmpFile('agent.csv', content));

    expect(cases).toEqual([
      {
        input: 'hi',
        turns: ['and then?'],
        expectedToolCalls: [{ name: 'search', arguments: { q: 'x' } }],
        expectedPassages: ['doc:0'],
      },
      { input: 'plain' },
    ]);
  });

  it('reports a JSON cell that does not parse or fit the schema', async () => {
    await expect(loadCsv(writeTmpFile('bad.csv', 'input,turns\nhi,[not json'))).rejects.toThrow(
      'Invalid case at line 2: turns: not valid JSON'
    );
    await expect(
      loadCsv(writeTmpFile('bad2.csv', 'input,expectedToolCalls\nhi,"[{""arguments"":{}}]"'))
    ).rejects.toThrow('Invalid case at line 2: expectedToolCalls.0.name');
  });
});
