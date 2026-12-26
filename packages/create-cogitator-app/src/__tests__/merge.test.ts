import { describe, it, expect } from 'vitest';
import { parseDocument } from 'yaml';
import { unifiedDiff } from '../kit/diff.js';
import { applyOps, applyYamlOps, merge3 } from '../kit/merge.js';

describe('unifiedDiff', () => {
  it('prints hunks with context the way git does', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n') + '\n';
    const after = ['a', 'b', 'c', 'd', 'E', 'f', 'g', 'h', 'i', 'j', 'k'].join('\n') + '\n';
    expect(unifiedDiff('letters.txt', before, after)).toBe(
      [
        '--- a/letters.txt',
        '+++ b/letters.txt',
        '@@ -2,9 +2,10 @@',
        ' b',
        ' c',
        ' d',
        '-e',
        '+E',
        ' f',
        ' g',
        ' h',
        ' i',
        ' j',
        '+k',
        '',
      ].join('\n')
    );
  });

  it('splits distant changes into separate hunks', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const changed = lines.map((line, i) => (i === 1 || i === 27 ? `${line}!` : line));
    const diff = unifiedDiff('f', lines.join('\n') + '\n', changed.join('\n') + '\n');
    expect(diff.match(/^@@/gm)).toHaveLength(2);
    expect(diff).toContain('@@ -1,5 +1,5 @@');
    expect(diff).toContain('@@ -25,6 +25,6 @@');
  });

  it('shows created and deleted files against /dev/null, and equal ones not at all', () => {
    expect(unifiedDiff('a.ts', 'x\ny\n', 'x\ny\n')).toBe('');
    expect(unifiedDiff('new.ts', undefined, 'x\n')).toBe(
      '--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,1 @@\n+x\n'
    );
    expect(unifiedDiff('old.ts', 'x\n', undefined)).toBe(
      '--- a/old.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-x\n'
    );
  });
});

describe('merge3', () => {
  it.each<[string, unknown, unknown, unknown, unknown]>([
    [
      'takes what the generator changed and keeps what the user added',
      { deps: { a: '1' }, old: 1 },
      { deps: { a: '1' }, old: 1, mine: true },
      { deps: { a: '1', b: '2' } },
      { deps: { a: '1', b: '2' }, mine: true },
    ],
    [
      'keeps what only the user changed',
      { model: 'a', x: 1 },
      { model: 'mine', x: 1 },
      { model: 'a', x: 2 },
      { model: 'mine', x: 2 },
    ],
    ['accepts the same change on both sides', { a: 1 }, { a: 2 }, { a: 2 }, { a: 2 }],
    [
      'merges lists of plain values as sets',
      { secrets: ['A', 'B'] },
      { secrets: ['A', 'B', 'MINE'] },
      { secrets: ['A', 'C'] },
      { secrets: ['A', 'MINE', 'C'] },
    ],
  ])('%s', (_case, base, ours, theirs, merged) => {
    const outcome = merge3(base, ours, theirs);
    expect(outcome.conflicts).toEqual([]);
    expect(applyOps(ours, outcome.ops)).toEqual(merged);
  });

  it.each<[string, unknown, unknown, unknown]>([
    ['changed differently by both', { port: 3000 }, { port: 8080 }, { port: 4000 }],
    ['deleted by the user and changed by the generator', { port: 1 }, {}, { port: 2 }],
    ['changed by the user and dropped by the generator', { port: 1 }, { port: 2 }, {}],
    ['added differently by both', {}, { port: 1 }, { port: 2 }],
  ])('reports a key %s, and touches nothing', (_case, base, ours, theirs) => {
    expect(merge3(base, ours, theirs)).toEqual({ ops: [], conflicts: [['port']] });
  });
});

describe('applyYamlOps', () => {
  it("keeps the user's comments and layout and spaces a new section", () => {
    const text = '# my notes\nllm:\n  defaultModel: mine # pinned\n';
    const doc = parseDocument(text);
    const base = { llm: { defaultModel: 'openai/gpt' } };
    const theirs = { ...base, memory: { adapter: 'sqlite' } };
    applyYamlOps(doc, merge3(base, doc.toJS(), theirs).ops);
    expect(doc.toString()).toBe(
      '# my notes\nllm:\n  defaultModel: mine # pinned\n\nmemory:\n  adapter: sqlite\n'
    );
  });
});
