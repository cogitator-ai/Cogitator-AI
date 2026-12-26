import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { grade, type RunCapture } from '../plugin-evals/graders';
import {
  createPluginEvalJudge,
  type PluginEvalJudge,
  type JudgeQuestion,
} from '../plugin-evals/judge';
import type { PluginEvalGrader, PluginEvalToolCall, PluginEvalVote } from '../plugin-evals/types';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(files: Record<string, string | Buffer> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-evals-graders-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

function capture(fields: Partial<RunCapture> = {}): RunCapture {
  return {
    prompt: 'Greet Ada.',
    lastMessage: '',
    entries: [],
    toolCalls: [],
    mockCalls: [],
    filesCreated: [],
    workspaceRoot: '/nowhere/workspace',
    caseDir: '/nowhere/case',
    ...fields,
  };
}

function call(name: string, tool: string, input: Record<string, unknown> = {}): PluginEvalToolCall {
  return { id: `call-${name}`, name, tool, input };
}

function judgeOf(...verdicts: PluginEvalVote['verdict'][]) {
  const asked: JudgeQuestion[] = [];
  const judge: PluginEvalJudge = {
    ask: (question) => {
      asked.push(question);
      return Promise.resolve({
        votes: verdicts.map((verdict) => ({ verdict, reasoning: `says ${verdict}` })),
        costUsd: 0.03,
      });
    },
  };
  return { judge, asked };
}

async function passes(grader: PluginEvalGrader, run: RunCapture): Promise<boolean> {
  return (await grade(grader, run, judgeOf().judge)).passed;
}

describe('grade', () => {
  it('matches a regex, counts its matches and accepts a missing file only when none is wanted', async () => {
    const workspaceRoot = folder({ 'notes.txt': 'Hello Ada' });
    const outside = folder({ 'secret.txt': 'Hello Ada' });
    const run = capture({ lastMessage: 'hello Ada, HELLO Bob', workspaceRoot });
    const regex = (fields: Partial<Extract<PluginEvalGrader, { type: 'regex' }>>) =>
      passes(
        {
          name: 'r',
          type: 'regex',
          weight: 1,
          pattern: 'hello',
          flags: '',
          match: 'contains',
          target: 'last_message',
          ...fields,
        },
        run
      );
    const file = (path: string) => ({ source: 'file' as const, path });

    expect(await regex({})).toBe(true);
    expect(await regex({ match: 'not_contains' })).toBe(false);
    expect(await regex({ pattern: 'bye' })).toBe(false);
    expect(await regex({ pattern: 'bye', match: 'not_contains' })).toBe(true);
    expect(await regex({ match: 'count:1' })).toBe(true);
    expect(await regex({ match: 'count:2' })).toBe(false);
    expect(await regex({ match: 'count:2', flags: 'i' })).toBe(true);
    expect(await regex({ pattern: 'Hello', target: file('notes.txt') })).toBe(true);
    for (const path of ['gone.txt', join(outside, 'secret.txt'), '.']) {
      expect(await regex({ pattern: 'Hello', target: file(path) })).toBe(false);
      expect(await regex({ match: 'not_contains', target: file(path) })).toBe(true);
    }
  });

  it('counts the calls of a tool within its bounds, by name and input', async () => {
    const run = capture({
      toolCalls: [
        call('Bash', 'run_command', { command: 'echo hi' }),
        call('Bash', 'run_command', { command: 'ls' }),
        call('Agent', 'agent'),
      ],
    });
    const used = (tool: string, min: number, max?: number, inputMatch?: string) =>
      passes({ name: 't', type: 'tool_used', weight: 1, tool, min, max, inputMatch }, run);

    expect(await used('Bash', 2)).toBe(true);
    expect(await used('Bash', 3)).toBe(false);
    expect(await used('run_command', 1, 2)).toBe(true);
    expect(await used('Bash', 0, 1)).toBe(false);
    expect(await used('Bash', 1, 1, 'echo')).toBe(true);
    expect(await used('Write', 0, 0)).toBe(true);
    expect(await used('Task', 1)).toBe(true);
    expect(await used('Task', 2)).toBe(false);
  });

  it('wants both calls of an order made, the first one first', async () => {
    const run = capture({
      toolCalls: [
        call('Read', 'read_file', { path: 'a' }),
        call('Write', 'write_file'),
        call('Read', 'read_file', { path: 'b' }),
      ],
    });
    const order = (before: string, after: string, inputMatch?: string) =>
      passes(
        {
          name: 'o',
          type: 'tool_order',
          weight: 1,
          before: { tool: before, inputMatch },
          after: { tool: after },
        },
        run
      );

    expect(await order('Read', 'Write')).toBe(true);
    expect(await order('Write', 'Read')).toBe(false);
    expect(await order('Read', 'Write', '"b"')).toBe(false);
    expect(await order('Read', 'Read')).toBe(false);
    expect(await order('Bash', 'Write')).toBe(false);
    expect(await order('Read', 'Bash')).toBe(false);
  });

  it('looks for created files, or for none', async () => {
    const run = capture({ filesCreated: ['out/card.txt'] });
    const file = (path: string, exists: boolean) =>
      passes({ name: 'f', type: 'file_exists', weight: 1, path, exists }, run);

    expect(await file('**/*.txt', true)).toBe(true);
    expect(await file('*.txt', true)).toBe(false);
    expect(await file('**/*.txt', false)).toBe(false);
    expect(await file('*.txt', false)).toBe(true);
  });

  it('passes a judged run on a majority of PASS votes, whatever the others are', async () => {
    const judged = async (...verdicts: PluginEvalVote['verdict'][]) => {
      const { passed, explanation, costUsd } = await grade(
        { name: 'j', type: 'llm', weight: 1, criteria: 'polite', focus: 'last_message' },
        capture({ lastMessage: 'Hi' }),
        judgeOf(...verdicts).judge
      );
      expect(costUsd).toBe(0.03);
      return [passed, explanation];
    };

    expect(await judged('PASS', 'FAIL', 'PASS')).toEqual([true, '2 of 3 votes PASS: says PASS']);
    expect(await judged('PASS', 'FAIL', 'FAIL')).toEqual([false, '1 of 3 votes PASS: says FAIL']);
    expect(await judged('PASS', 'ERROR', 'ERROR')).toEqual([
      false,
      '1 of 3 votes PASS: says ERROR',
    ]);
  });

  it('shows the judge both ends of a long trace, and no binary or missing file', async () => {
    const workspaceRoot = folder({ 'image.png': Buffer.from([1, 0, 2]) });
    const entries = Array.from({ length: 26 }, (_, at) => ({
      role: 'user' as const,
      text: `m${at}`,
    }));
    const { judge, asked } = judgeOf('PASS', 'PASS', 'PASS');
    const ask = (focus: Extract<PluginEvalGrader, { type: 'llm' }>['focus'], length = 26) =>
      grade(
        { name: 'j', type: 'llm', weight: 1, criteria: 'c', focus },
        capture({ workspaceRoot, entries: entries.slice(0, length) }),
        judge
      );
    const seen = (evidence: string | undefined) => evidence?.match(/m\d+|\.\.\. .* \.\.\./g);

    expect(seen((await ask('trace', 24)).evidence)).toHaveLength(24);
    expect(seen((await ask('trace')).evidence)).toEqual([
      ...entries.slice(0, 12).map((entry) => entry.text),
      '... 2 messages left out ...',
      ...entries.slice(14).map((entry) => entry.text),
    ]);
    expect(asked).toHaveLength(2);
    expect((await ask({ source: 'file', path: 'image.png' })).passed).toBe(false);
    expect((await ask({ source: 'file', path: 'gone.md' })).passed).toBe(false);
    expect(asked).toHaveLength(2);
  });

  it('fails a baseline whose reference cannot be read without asking the judge', async () => {
    const { judge, asked } = judgeOf('PASS', 'PASS', 'PASS');
    const verdict = await grade(
      { name: 'b', type: 'baseline', weight: 1, criteria: 'c', baselineFile: 'reference.jsonl' },
      capture({ caseDir: folder({ 'reference.jsonl': '{broken' }) }),
      judge
    );

    expect(verdict).toEqual({
      passed: false,
      explanation: 'reference.jsonl: line 1 is not JSON',
    });
    expect(asked).toEqual([]);
  });
});

describe('createPluginEvalJudge', () => {
  it('turns answers that are neither PASS nor FAIL, and failed runs, into ERROR votes', async () => {
    const answers = ['{"score": 1, "reasoning": "ok"}', '{"score": 0.5}'];
    const judge = createPluginEvalJudge(
      {
        run: () => {
          const output = answers.shift();
          return output === undefined
            ? Promise.reject(new Error('rate limited'))
            : Promise.resolve({ output, usage: usageOf(0.01) });
        },
      },
      'mock/judge'
    );

    const { votes, costUsd } = await judge.ask({
      kind: 'llm',
      criteria: 'c',
      evidence: 'e',
      prompt: 'p',
    });

    expect(votes.map((vote) => vote.verdict).sort()).toEqual(['ERROR', 'ERROR', 'PASS']);
    expect(votes.map((vote) => vote.reasoning)).toEqual(
      expect.arrayContaining(['ok', expect.stringContaining('0.5'), 'rate limited'])
    );
    expect(costUsd).toBeCloseTo(0.02);
  });
});

function usageOf(cost: number) {
  return { inputTokens: 1, outputTokens: 1, totalTokens: 2, cost, duration: 1 };
}
