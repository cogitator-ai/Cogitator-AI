import { describe, expect, it } from 'vitest';
import { parseSkillFile, splitSkillFile, splitToolList } from '../skills/frontmatter';

const origin = {
  folderName: 'pdf-processing',
  location: '/skills/pdf-processing',
  path: '/skills/pdf-processing/SKILL.md',
  source: 'host' as const,
};

function skill(frontmatter: string, body = '# PDF\n\nSteps.'): string {
  return `---\n${frontmatter}\n---\n${body}`;
}

describe('splitSkillFile', () => {
  it('accepts a byte order mark, CRLF line ends and spaces after the fences', () => {
    expect(splitSkillFile('﻿---  \r\nname: a\r\n--- \r\nBody')).toEqual({
      frontmatter: 'name: a\r\n',
      body: 'Body',
    });
  });

  it('finds no frontmatter in a file that does not start with one or never closes it', () => {
    expect(splitSkillFile('# Title\n---\nname: a\n---\n')).toBeUndefined();
    expect(splitSkillFile('---\nname: a\n')).toBeUndefined();
    expect(splitSkillFile('')).toBeUndefined();
    expect(splitSkillFile('---\nname: a')).toBeUndefined();
  });

  it('keeps later --- lines in the body, and an empty body of a file that ends at the fence', () => {
    expect(splitSkillFile('---\na: 1\n---\nintro\n---\nmore')?.body).toBe('intro\n---\nmore');
    expect(splitSkillFile('---\na: 1\n---')).toEqual({ frontmatter: 'a: 1\n', body: '' });
  });
});

describe('parseSkillFile', () => {
  it('reads every field of a valid skill', () => {
    const parsed = parseSkillFile(
      skill(
        [
          'name: pdf-processing',
          'description: Extract PDF text and fill forms. Use when handling PDFs.',
          'license: Apache-2.0',
          'compatibility: Requires poppler-utils',
          'metadata:',
          '  author: example-org',
          '  version: "1.0"',
          'allowed-tools: Bash(git:*) Bash(jq:*)  Read',
        ].join('\n')
      ),
      origin
    );

    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.manifest).toEqual({
      name: 'pdf-processing',
      description: 'Extract PDF text and fill forms. Use when handling PDFs.',
      license: 'Apache-2.0',
      compatibility: 'Requires poppler-utils',
      metadata: { author: 'example-org', version: '1.0' },
      allowedTools: ['Bash(git:*)', 'Bash(jq:*)', 'Read'],
      location: '/skills/pdf-processing',
      source: 'host',
    });
  });

  it.each([
    ['without a description', skill('name: pdf-processing')],
    ['with a blank description', skill('name: pdf-processing\ndescription: "  "')],
    ['without frontmatter', '# Just markdown'],
    ['with invalid YAML', skill('description: PDFs.\nname: [unclosed')],
    ['with a frontmatter that is no mapping', skill('- a\n- b')],
  ])('skips a skill %s, with an error', (_, text) => {
    const parsed = parseSkillFile(text, origin);
    expect(parsed.manifest).toBeUndefined();
    expect(parsed.diagnostics).toEqual([expect.objectContaining({ level: 'error' })]);
  });

  it('skips a frontmatter whose aliases expand without end', () => {
    const lines = ['description: PDFs.', 'a0: &a0 [x, x, x, x, x, x, x, x, x, x]'];
    for (let i = 1; i < 9; i++) {
      lines.push(`a${i}: &a${i} [${Array.from({ length: 10 }, () => `*a${i - 1}`).join(', ')}]`);
    }
    const parsed = parseSkillFile(skill(lines.join('\n')), origin);
    expect(parsed.manifest).toBeUndefined();
    expect(parsed.diagnostics).toEqual([expect.objectContaining({ level: 'error' })]);
  });

  it('loads a skill whose name breaks the rules, with a warning for each rule', () => {
    for (const name of ['PDF-Processing', '-pdf', 'pdf--processing', 'a'.repeat(65)]) {
      const parsed = parseSkillFile(skill(`name: ${name}\ndescription: PDFs.`), {
        ...origin,
        folderName: name,
      });
      expect(parsed.manifest?.name).toBe(name);
      expect(parsed.diagnostics).toEqual([expect.objectContaining({ level: 'warning' })]);
    }
  });

  it('warns when the name does not match the folder', () => {
    const parsed = parseSkillFile(skill('name: pdf\ndescription: PDFs.'), origin);
    expect(parsed.manifest?.name).toBe('pdf');
    expect(parsed.diagnostics).toEqual([
      expect.objectContaining({
        level: 'warning',
        message: 'name "pdf" does not match the folder name "pdf-processing"',
      }),
    ]);
  });

  it('takes the folder name for a skill without a name', () => {
    const parsed = parseSkillFile(skill('description: PDFs.'), origin);
    expect(parsed.manifest?.name).toBe('pdf-processing');
    expect(parsed.diagnostics[0]?.level).toBe('warning');
  });

  it('reads metadata as strings, leaving out what is not a scalar', () => {
    const parsed = parseSkillFile(
      skill(
        'name: pdf-processing\ndescription: PDFs.\nmetadata:\n  version: 1.5\n  beta: true\n  tags: [a, b]\n  owner: me'
      ),
      origin
    );
    expect(parsed.manifest?.metadata).toEqual({ version: '1.5', beta: 'true', owner: 'me' });
    expect(parsed.diagnostics.map((d) => d.message)).toEqual([
      'metadata.version is not a string, it is read as "1.5"',
      'metadata.beta is not a string, it is read as "true"',
      'metadata.tags is not a string, it is ignored',
    ]);
  });

  it('splits a tool list on commas and spaces, but never inside parentheses', () => {
    expect(splitToolList('Bash(git status *), Read Edit(./docs/a b.md)')).toEqual([
      'Bash(git status *)',
      'Read',
      'Edit(./docs/a b.md)',
    ]);
    expect(splitToolList('Read) Bash(rg (a b) c) Edit')).toEqual([
      'Read)',
      'Bash(rg (a b) c)',
      'Edit',
    ]);
  });

  it('takes allowed-tools as a list too, each entry split on its own', () => {
    const listed = parseSkillFile(
      skill(
        'name: pdf-processing\ndescription: PDFs.\nallowed-tools:\n  - Read, Grep\n  - Bash(git status *)'
      ),
      origin
    );
    expect(listed.manifest?.allowedTools).toEqual(['Read', 'Grep', 'Bash(git status *)']);
    expect(listed.diagnostics).toEqual([]);
  });

  it('warns about a description or compatibility past their limits and keeps them', () => {
    const parsed = parseSkillFile(
      skill(
        `name: pdf-processing\ndescription: ${'d'.repeat(1025)}\ncompatibility: ${'c'.repeat(501)}`
      ),
      origin
    );
    expect(parsed.manifest?.description).toHaveLength(1025);
    expect(parsed.manifest?.compatibility).toHaveLength(501);
    expect(parsed.diagnostics.map((d) => d.level)).toEqual(['warning', 'warning']);
  });

  it('reports unknown YAML tags as diagnostics, not process warnings', async () => {
    const emitted: unknown[] = [];
    const listener = (warning: unknown) => emitted.push(warning);
    process.on('warning', listener);
    const parsed = parseSkillFile(
      skill('name: pdf-processing\ndescription: !foo PDFs.\nmetadata:\n  x: !!js/function "f"'),
      origin
    );
    await new Promise((resolve) => setImmediate(resolve));
    process.off('warning', listener);
    expect(parsed.manifest?.description).toBe('PDFs.');
    expect(parsed.diagnostics.map((d) => d.message)).toEqual([
      'The frontmatter YAML: Unresolved tag: !foo',
      'The frontmatter YAML: Unresolved tag: tag:yaml.org,2002:js/function',
    ]);
    expect(emitted).toEqual([]);
  });

  it('leaves out each optional field of the wrong type with a warning, and unknown fields quietly', () => {
    const parsed = parseSkillFile(
      skill(
        [
          'name: pdf-processing',
          'description: PDFs.',
          'license: 2',
          'compatibility: [a]',
          'metadata: [a]',
          'allowed-tools: [Read, 3]',
          'model: some-model',
        ].join('\n')
      ),
      origin
    );
    expect(parsed.manifest).toEqual({
      name: 'pdf-processing',
      description: 'PDFs.',
      location: '/skills/pdf-processing',
      source: 'host',
    });
    expect(parsed.diagnostics.map((d) => [d.level, d.message.split(' ')[0]])).toEqual([
      ['warning', 'license'],
      ['warning', 'compatibility'],
      ['warning', 'metadata'],
      ['warning', 'allowed-tools'],
    ]);
  });

  it('reads optional fields left empty as not set, without a warning', () => {
    const parsed = parseSkillFile(
      skill(
        'name: pdf-processing\ndescription: PDFs.\nlicense:\ncompatibility:\nmetadata:\nallowed-tools:'
      ),
      origin
    );
    expect(parsed.diagnostics).toEqual([]);
    expect(Object.keys(parsed.manifest ?? {}).sort()).toEqual([
      'description',
      'location',
      'name',
      'source',
    ]);
  });
});
