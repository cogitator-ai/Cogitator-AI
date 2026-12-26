import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { globMatches } from '../plugin-evals/glob';
import { dialectProblem, expectViolation, loadMocks, renderMock } from '../plugin-evals/mocks';
import { readMarkdown } from '../plugin-evals/schema';
import { loadSuite } from '../plugin-evals/suite';
import { caseGrants, claudeNameOf, grantCovers, parseGrant } from '../plugin-evals/tools';
import { parseTranscript, readableTranscript, traceLines } from '../plugin-evals/transcript';
import type { PluginEvalMockTool } from '../plugin-evals/types';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-evals-mocks-'));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

function mock(fields: Partial<PluginEvalMockTool>): PluginEvalMockTool {
  return { server: 's', tool: 't', body: '', error: false, expect: {}, dir: '/nowhere', ...fields };
}

describe('expect patterns', () => {
  it('accepts the dialect: literals, escapes, classes, quantifiers and anchors', () => {
    for (const source of [
      '^[a-z]+-\\d{2,4}$',
      'abc',
      '.*',
      '\\w+@\\w+\\.com',
      '[^\\]]?x*',
      'a\\$',
      '[]a]{2}',
      'x{3,}y$',
    ]) {
      expect(dialectProblem(source), source).toBeUndefined();
    }
  });

  it('refuses groups, alternation, backreferences, lazy quantifiers and stray anchors', () => {
    expect(dialectProblem('(ab)+')).toMatch(/group/);
    expect(dialectProblem('a|b')).toMatch(/alternation/);
    expect(dialectProblem('a\\1')).toMatch(/backreference/);
    expect(dialectProblem('a+?')).toMatch(/lazy/);
    expect(dialectProblem('a^b')).toMatch(/anchor/);
    expect(dialectProblem('*a')).toMatch(/nothing to repeat/);
    expect(dialectProblem('[ab')).toMatch(/unclosed/);
    expect(dialectProblem('a$b')).toMatch(/anchor/);
    expect(dialectProblem('a{2,1x}')).toMatch(/malformed/);
    expect(dialectProblem('a{3,2}')).toMatch(/not a valid regular expression/);
    expect(dialectProblem('a\\')).toMatch(/lone backslash/);
    expect(dialectProblem('a\\\\$b')).toMatch(/anchor/);
  });
});

describe('mocked tools', () => {
  it('checks types, patterns, literals and lists of the input', () => {
    const guarded = mock({
      expect: {
        title: { kind: 'type', type: 'string' },
        'meta.id': { kind: 'pattern', source: '^\\d+$', flags: '' },
        kind: { kind: 'literal', value: 'bug' },
        priority: { kind: 'oneOf', values: ['low', 'high'] },
      },
    });
    const valid = { title: 'x', meta: { id: '42' }, kind: 'bug', priority: 'low' };
    expect(expectViolation(guarded, valid)).toBeUndefined();
    expect(expectViolation(guarded, { ...valid, title: 3 })).toBe('title is not a string');
    expect(expectViolation(guarded, { ...valid, meta: { id: 'x' } })).toBe(
      'meta.id does not match /^\\d+$/'
    );
    expect(expectViolation(guarded, { ...valid, kind: 'task' })).toBe('kind is not "bug"');
    expect(expectViolation(guarded, { ...valid, priority: 'urgent' })).toBe(
      'priority is not one of "low", "high"'
    );
    expect(expectViolation(guarded, { ...valid, meta: { id: 42 } })).toBe(
      'meta.id is not a string'
    );
    expect(expectViolation(guarded, { ...valid, meta: { id: '4'.repeat(4096) } })).toBeUndefined();
    expect(expectViolation(guarded, { ...valid, meta: { id: '4'.repeat(4097) } })).toBe(
      'meta.id is longer than 4096 characters'
    );
    expect(expectViolation(guarded, { title: 'x' })).toBe('meta.id is missing');
  });

  it('tells the JSON types of an input apart', () => {
    const values = { string: '1', number: 1, boolean: true, array: [1], object: {}, null: null };
    const types = Object.keys(values) as (keyof typeof values)[];
    for (const type of types) {
      const guarded = mock({ expect: { 'list.0': { kind: 'type', type } } });
      const accepted = types.filter(
        (other) => expectViolation(guarded, { list: [values[other]] }) === undefined
      );
      expect(accepted).toEqual([type]);
      expect(expectViolation(guarded, { list: [] })).toBe('list.0 is missing');
    }
  });

  it('fills input fields and fixture files into the answer', () => {
    const dir = folder({ 'fixtures/42.json': '{"id":42}' });
    const answer = renderMock(
      mock({ dir, body: 'Issue {{input.title}} {{input.meta}} {{file:fixtures/{input.id}.json}}' }),
      { title: 'Broken', meta: { a: 1 }, id: 42 }
    );
    expect(answer).toBe('Issue Broken {"a":1} {"id":42}');
    expect(() => renderMock(mock({ dir, body: '{{file:../secret}}' }), {})).toThrow(
      'outside the mock directory'
    );
    expect(() =>
      renderMock(mock({ dir, body: '{{file:fixtures/{input.id}}}' }), { id: '../../secret' })
    ).toThrow('outside the mock directory');
    expect(() => renderMock(mock({ dir, body: '{{file:fixtures}}' }), {})).toThrow(
      'does not exist'
    );
    expect(renderMock(mock({ body: '[{{input.none}}] {{other}}' }), {})).toBe('[] {{other}}');
  });

  it('merges a case mock over the suite mock of the same tool and reads _tools.json', () => {
    const suite = folder({
      'tracker/create.md': 'suite create',
      'tracker/list.md': 'suite list',
      'tracker/_tools.json':
        '[{"name":"list","description":"List issues","inputSchema":{"type":"object","properties":{}}}]',
    });
    const caseDir = folder({ 'mocks/tracker/create.md': '---\nerror: true\n---\ncase create' });
    const { mocks } = loadMocks(suite, caseDir);
    expect(mocks.tracker?.map((m) => [m.tool, m.body, m.error])).toEqual([
      ['create', 'case create', true],
      ['list', 'suite list', false],
    ]);
    expect(mocks.tracker?.[1]?.description).toBe('List issues');
  });

  it('reports a broken suite mock under its server until the case brings its own', () => {
    const suite = folder({
      'tracker/create.md': '---\ntype: agent\n---\nAnswer.',
      'wiki/_tools.json': '{oops',
      'wiki/read.md': 'page',
    });
    const alone = loadMocks(suite, folder({}));
    expect(alone.mocks).toEqual({});
    expect(alone.problems.tracker).toMatch(/create\.md: type: agent mocks are not supported/);
    expect(alone.problems.wiki).toMatch(/_tools\.json: not valid JSON/);

    const { mocks, problems } = loadMocks(suite, folder({ 'mocks/tracker/create.md': 'filed' }));
    expect(mocks.tracker?.map((m) => m.body)).toEqual(['filed']);
    expect(Object.keys(problems)).toEqual(['wiki']);
  });

  it('refuses agent mocks and invalid expect patterns with the file in the error', () => {
    const agent = folder({
      'mocks/tracker/ask.md': '---\ntype: agent\n---\nAnswer as a tracker.',
    });
    expect(() => loadMocks(undefined, agent)).toThrow(
      /ask\.md: type: agent mocks are not supported/
    );
    const server = folder({ 'mocks/tracker/_server.md': '---\ntools: [a]\n---\nx' });
    expect(() => loadMocks(undefined, server)).toThrow(/_server\.md agent mocks are not supported/);
    const pattern = folder({
      'mocks/tracker/create.md': '---\nexpect:\n  title: /^(a|b)$/\n---\nx',
    });
    expect(() => loadMocks(undefined, pattern)).toThrow(/expect\.title has the pattern .*group/);
    const flag = folder({ 'mocks/tracker/create.md': '---\nexpect:\n  title: /a/g\n---\nx' });
    expect(() => loadMocks(undefined, flag)).toThrow(/uses a flag other than i and s/);
    const list = folder({ 'mocks/tracker/create.md': '---\nexpect:\n  title: []\n---\nx' });
    expect(() => loadMocks(undefined, list)).toThrow(/expect\.title must list literal values/);
  });
});

describe('tool grants', () => {
  it('reads rules with and without a specifier', () => {
    expect(parseGrant('Write')).toEqual({ rule: 'Write', tool: 'Write' });
    expect(parseGrant('Bash(npm test *)')).toEqual({
      rule: 'Bash(npm test *)',
      tool: 'Bash',
      specifier: 'npm test *',
    });
    expect(parseGrant('Bash(*)')).toEqual({ rule: 'Bash(*)', tool: 'Bash' });
    expect(parseGrant('not a rule')).toHaveProperty('error');
  });

  it('grants the read-only tools a case lists and reports the rest', () => {
    const granted = caseGrants(
      ['Read', 'Skill', 'Write', 'Bash', 'NotebookRead'],
      [{ rule: 'Bash(npm test *)', tool: 'Bash', specifier: 'npm test *' }]
    );
    expect(granted).toEqual({
      grants: [
        { rule: 'Bash(npm test *)', tool: 'Bash', specifier: 'npm test *' },
        { rule: 'Read', tool: 'Read' },
        { rule: 'Skill', tool: 'Skill' },
        { rule: 'NotebookRead', tool: 'NotebookRead' },
      ],
      notGranted: ['Write'],
      noCounterpart: ['NotebookRead'],
    });
  });

  it('takes a tool the run grants by another name or a wildcard as granted', () => {
    const asked = (tools: string[], ...rules: string[]) => {
      const granted = caseGrants(
        tools,
        rules.map((rule) => ({ rule, tool: rule }))
      );
      return 'error' in granted ? granted.error : granted.notGranted;
    };
    expect(asked(['write_file', 'Edit'], 'Write')).toEqual(['Edit']);
    expect(asked(['mcp__a__x', 'mcp__b__x'], 'mcp__a__*')).toEqual(['mcp__b__x']);
    expect(asked(['not a rule'])).toMatch(/^allowed_tools: "not a rule"/);
  });

  it('maps Claude Code names to Cogitator tools and back', () => {
    expect(grantCovers('Read', 'read_file')).toBe(true);
    expect(grantCovers('Skill', 'read_skill_file')).toBe(true);
    expect(grantCovers('Read', 'write_file')).toBe(false);
    expect(grantCovers('mcp__plugin_p_s__*', 'mcp__plugin_p_s__create')).toBe(true);
    expect(claudeNameOf('run_command')).toBe('Bash');
    expect(claudeNameOf('my_tool')).toBe('my_tool');
  });
});

describe('globs', () => {
  it('matches within and across path segments, classes and alternatives', () => {
    expect(globMatches('*.txt', 'card.txt')).toBe(true);
    expect(globMatches('*.txt', 'out/card.txt')).toBe(false);
    expect(globMatches('**/*.txt', 'out/deep/card.txt')).toBe(true);
    expect(globMatches('**/*.txt', 'card.txt')).toBe(true);
    expect(globMatches('{card,note}-[0-9].md', 'note-3.md')).toBe(true);
    expect(globMatches('gre?ts', 'greets')).toBe(true);
    expect(globMatches('gre?ts', 'gre/ts')).toBe(false);
    expect(globMatches('[!0-9]*', '1a')).toBe(false);
    expect(globMatches('[!0-9]*', 'a1')).toBe(true);
    expect(globMatches('out/**', 'out/deep/card.txt')).toBe(true);
    expect(globMatches('a.b', 'aXb')).toBe(false);
    expect(globMatches('\\*', 'a')).toBe(false);
    expect(globMatches('\\*', '*')).toBe(true);
    expect(globMatches('a,b}', 'a,b}')).toBe(true);
    expect(globMatches('[a', '[a')).toBe(true);
  });
});

describe('transcripts', () => {
  it('reads Claude Code session lines and writes them back as trace lines', () => {
    const text = [
      JSON.stringify({ type: 'summary', summary: 'skipped' }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Read it' } }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hidden' },
            { type: 'text', text: 'Reading.' },
            { type: 'tool_use', id: 'u1', name: 'Read', input: { file_path: '/a' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'u1', content: [{ type: 'text', text: 'body' }] },
          ],
        },
      }),
    ].join('\n');
    const entries = parseTranscript(text);
    expect(entries).toEqual([
      { role: 'user', text: 'Read it' },
      {
        role: 'assistant',
        text: 'Reading.',
        toolCalls: [{ id: 'u1', name: 'Read', input: { file_path: '/a' } }],
      },
      { role: 'tool', toolUseId: 'u1', name: 'Read', content: 'body', isError: false },
    ]);
    if ('error' in entries) throw new Error(entries.error);
    expect(parseTranscript(traceLines(entries).join('\n'))).toEqual(entries);
  });

  it('keeps plain messages and failed tool results, and says which line is broken', () => {
    const lines = [
      { role: 'system', content: 'skipped' },
      { type: 'progress', role: 'user', content: 'skipped' },
      { role: 'assistant', content: 'Hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'Reading.' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }] },
      { role: 'user', content: [{ type: 'tool_use', name: 'Bash' }, 'junk'] },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'gone', content: { a: 1 }, is_error: true }],
      },
    ];
    const entries = parseTranscript(lines.map((line) => JSON.stringify(line)).join('\n\n'));
    expect(entries).toEqual([
      { role: 'assistant', text: 'Hi', toolCalls: [] },
      { role: 'assistant', text: 'Reading.', toolCalls: [] },
      { role: 'tool', toolUseId: 'gone', name: 'unknown', content: '{"a":1}', isError: true },
    ]);
    if ('error' in entries) throw new Error(entries.error);
    expect(traceLines(entries).at(-1)).toContain('"is_error":true');

    expect(parseTranscript('\n{oops')).toEqual({ error: 'line 2 is not JSON' });
    expect(parseTranscript('[]')).toEqual({ error: 'line 1 is not a JSON object' });
    expect(parseTranscript('{"role":"user"}')).toEqual({
      error: 'line 1 has no content string or list of blocks',
    });
  });

  it('shows a judge who said what, with long tool results cut', () => {
    expect(
      readableTranscript([
        { role: 'user', text: 'Read it' },
        { role: 'assistant', text: '', toolCalls: [{ id: 'u1', name: 'Read', input: { a: 1 } }] },
        { role: 'tool', toolUseId: 'u1', name: 'Read', content: 'x'.repeat(4000), isError: false },
        { role: 'tool', toolUseId: 'u2', name: 'Bash', content: 'y'.repeat(4003), isError: true },
        { role: 'assistant', text: 'Done', toolCalls: [] },
      ])
    ).toBe(
      [
        '[user]\nRead it',
        '[tool call Read] {"a":1}',
        `[tool result Read]\n${'x'.repeat(4000)}`,
        `[tool result Bash, error]\n${'y'.repeat(4000)}... (3 more characters)`,
        '[assistant]\nDone',
      ].join('\n\n')
    );
  });
});

describe('markdown files', () => {
  it('splits frontmatter from the body and treats a file without it as all body', () => {
    expect(readMarkdown('---\ntype: llm\n---\n\nPASS if x.\n')).toEqual({
      fields: { type: 'llm' },
      body: '\nPASS if x.\n',
    });
    expect(readMarkdown('Just a prompt')).toEqual({ fields: {}, body: 'Just a prompt' });
    expect(readMarkdown('\uFEFF---\n---\nPASS')).toEqual({ fields: {}, body: 'PASS' });
    expect(readMarkdown('---\ntype: llm\n')).toEqual({
      error: 'the frontmatter has no closing --- line',
    });
    expect(readMarkdown('---\n- a\n---\n')).toEqual({
      error: 'the frontmatter is not a YAML mapping',
    });
  });
});

describe('loadSuite', () => {
  const suiteOf = (root: string, options: Partial<Parameters<typeof loadSuite>[0]> = {}) =>
    loadSuite({ cwd: root, installed: () => Promise.resolve(undefined), ...options });
  const manifest = { '.claude-plugin/plugin.json': '{"name":"demo"}' };
  const yaml = (name: string, ...lines: string[]) =>
    ['schema_version: "1.1"', `name: ${name}`, ...lines, ''].join('\n');

  it('says what is wrong with each case it refuses', async () => {
    const grader = '---\ntype: regex\npattern: Hello\n---\n';
    const refused: Record<string, [files: Record<string, string>, error: string]> = {
      'a-first': [{ 'prompt.md': '---\nname: same\n---\nGreet.' }, 'at least one grader'],
      'add-dirs-missing': [
        {
          'prompt.md': 'Greet.',
          'case.yaml': yaml('add-dirs-missing', 'context:', '  add_dirs: [docs]'),
        },
        'context.add_dirs docs is not a directory of the case',
      ],
      'add-dirs-outside': [
        {
          'prompt.md': 'Greet.',
          'case.yaml': yaml('add-dirs-outside', 'context:', '  add_dirs: [../a-first]'),
        },
        'context.add_dirs ../a-first contains ..',
      ],
      'baseline-broken': [
        {
          'prompt.md': 'Greet.',
          'reference.jsonl': '{oops',
          'graders/hello.md':
            '---\ntype: baseline\nbaseline_file: reference.jsonl\n---\nAs polite.',
        },
        'baseline_file reference.jsonl: line 1 is not JSON',
      ],
      'broken-yaml': [{ 'prompt.md': 'Greet.', 'case.yaml': '[a' }, 'invalid case.yaml'],
      'file-outside': [
        {
          'prompt.md': 'Greet.',
          'graders/hello.md':
            '---\ntype: regex\npattern: x\ntarget: { source: file, path: out/../../x }\n---\n',
        },
        'target.path must be a path inside the workspace',
      ],
      'focus-outside': [
        {
          'prompt.md': 'Greet.',
          'graders/hello.md':
            '---\ntype: llm\nfocus: { source: file, path: /etc/hosts }\n---\nPolite.',
        },
        'focus.path must be a path inside the workspace',
      ],
      'history-broken': [
        {
          'prompt.md': 'Greet.',
          'history.jsonl': '{oops',
          'case.yaml': yaml('history-broken', 'context:', '  history_file: history.jsonl'),
        },
        'context.history_file history.jsonl: line 1 is not JSON',
      ],
      'max-below-min': [
        {
          'prompt.md': 'Greet.',
          'graders/hello.md': '---\ntype: tool_used\ntool: Bash\nmin: 2\nmax: 1\n---\n',
        },
        'max is below min',
      ],
      'no-prompt': [{ 'prompt.md': '---\nruns: 1\n---\n' }, 'the case has no prompt'],
      'plugin-missing': [
        { 'prompt.md': '---\nplugins: [../gone]\n---\nGreet.' },
        'plugins: ../gone is not a plugin directory',
      ],
      'same-graders': [
        {
          'prompt.md': 'Greet.',
          'case.yaml': yaml(
            'same-graders',
            'graders:',
            '  - { name: hello, type: tool_used, tool: Bash }'
          ),
        },
        'two graders are named hello',
      ],
      'scaffold-outside': [
        {
          'prompt.md': 'Greet.',
          'case.yaml': yaml('scaffold-outside', 'context:', '  scaffold_script: ../setup.sh'),
        },
        'context.scaffold_script ../setup.sh must be a path inside the case directory',
      ],
      'z-second': [{ 'prompt.md': 'Greet.' }, ''],
      'z-third': [
        { 'prompt.md': '---\nname: z-second\n---\nGreet.' },
        'another case is also named z-second',
      ],
    };
    const files = Object.entries(refused).flatMap(([name, [contents]]) =>
      Object.entries({
        ...(name === 'a-first' ? {} : { 'graders/hello.md': grader }),
        ...contents,
      }).map(([file, content]) => [`evals/${name}/${file}`, content])
    );
    const { cases } = await suiteOf(
      folder({ ...manifest, ...(Object.fromEntries(files) as Record<string, string>) })
    );

    expect(cases.map((entry) => entry.path)).toEqual(Object.keys(refused));
    for (const { path, error } of cases) {
      const wanted = refused[path][1];
      if (wanted === '') expect(error).toBeUndefined();
      else expect(error, path).toContain(wanted);
    }
  });

  it('prefers prompt.md over case.yaml and falls back to the defaults', async () => {
    const root = folder({
      ...manifest,
      'evals/both/prompt.md':
        '---\nruns: 2\ntags: [front]\nenv: { EVAL_A: front }\n---\n Greet. \n',
      'evals/both/case.yaml': yaml(
        'both',
        'runs: 5',
        'tags: [yaml]',
        'execution:',
        '  prompt: Ignored',
        '  max_turns: 4',
        '  env: { EVAL_A: yaml, EVAL_B: 1 }',
        'graders:',
        '  - { name: created, type: file_exists, path: a.txt }'
      ),
      'evals/both/graders/judged.md': '---\ntype: llm\nweight: 2\n---\nIs it polite?\n',
      'evals/plain/case.yaml': yaml(
        'plain',
        'execution: { prompt: Greet. }',
        'graders: [{ name: used, type: tool_used, tool: Bash }]'
      ),
    });
    const [both, plain] = (await suiteOf(root)).cases.map((entry) => entry.case);

    expect(both).toMatchObject({
      prompt: 'Greet.',
      runs: 2,
      tags: ['front'],
      maxTurns: 4,
      timeoutSeconds: 300,
      env: { EVAL_A: 'front', EVAL_B: '1' },
      graders: [
        { name: 'created', type: 'file_exists', path: 'a.txt', exists: true, weight: 1 },
        {
          name: 'judged',
          type: 'llm',
          criteria: 'Is it polite?',
          focus: 'last_message',
          weight: 2,
        },
      ],
    });
    expect(plain).toMatchObject({
      prompt: 'Greet.',
      runs: 3,
      tags: [],
      maxTurns: 10,
      graders: [{ name: 'used', type: 'tool_used', tool: 'Bash', min: 1 }],
    });
  });

  it('refuses a target that is no plugin, no case file or no installed plugin', async () => {
    const root = folder({
      'loose/prompt.md': 'Greet.',
      'loose/notes.md': 'Notes.',
      'empty/.claude-plugin/plugin.json': '{"name":"empty"}',
    });
    for (const [target, error] of [
      ['loose', 'is not a plugin directory'],
      ['loose/notes.md', 'is not a prompt.md or case.yaml file'],
      ['loose/prompt.md', 'No plugin encloses loose/prompt.md'],
      ['./gone', 'No plugin directory or case file at ./gone'],
      ['gone', 'no installed plugin is named gone'],
      ['demo@skills-dir', 'skills-directory plugins are not supported'],
      ['empty', 'No eval cases found under'],
    ]) {
      await expect(suiteOf(root, { target }), target).rejects.toThrow(error);
    }
  });
});
