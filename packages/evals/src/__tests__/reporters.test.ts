import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { report } from '../reporters';
import type { AggregatedMetric, EvalSuiteResult, ReporterType } from '../reporters';

const figures = (name: string, mean: number, count?: number): AggregatedMetric => ({
  name,
  mean,
  median: 0.75,
  min: 0,
  max: 1,
  stdDev: 0.7,
  p50: 0.75,
  p95: 0.95,
  p99: 0.99,
  ...(count !== undefined && { count }),
});

function makeResult(overrides?: Partial<EvalSuiteResult>): EvalSuiteResult {
  return {
    results: [
      {
        case: { input: 'What is 2+2?', expected: '4' },
        output: '4',
        duration: 120,
        scores: [
          { name: 'exactMatch', score: 1 },
          { name: 'relevance', score: 0.95, details: 'highly relevant' },
        ],
      },
      {
        case: { input: 'Translate hello' },
        output: 'bonjour',
        duration: 250,
        scores: [{ name: 'relevance', score: 0 }],
      },
    ],
    aggregated: { exactMatch: figures('exactMatch', 0.5), relevance: figures('relevance', 1 / 3) },
    assertions: [
      { name: 'exactMatch >= 0.8', passed: false, message: 'exactMatch mean 0.5 < 0.8' },
      { name: 'relevance >= 0.3', passed: true, message: 'relevance is fine' },
    ],
    stats: { total: 2, duration: 370, cost: 0.0012 },
    ...overrides,
  };
}

let dir: string;
let logs: string[];
let savedExitCode: typeof process.exitCode;
let exit: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'evals-reporters-'));
  logs = [];
  savedExitCode = process.exitCode;
  process.exitCode = undefined;
  exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(stripVTControlCharacters(args.map(String).join(' ')).trim());
  });
});

afterEach(() => {
  process.exitCode = savedExitCode;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const cells = (line: string) => line.split(/\s{2,}/);

describe('console reporter', () => {
  it('prints the figures of each metric, the assertions and the totals', () => {
    report(makeResult(), 'console');

    const at = logs.findIndex((line) => line.startsWith('Metric'));
    expect(cells(logs[at])).toEqual(['Metric', 'Mean', 'Median', 'P95', 'Min', 'Max']);
    expect(cells(logs[at + 2])).toEqual(['exactMatch', '0.5000', '0.7500', '0.9500', '0', '1']);
    expect(cells(logs[at + 3])).toEqual(['relevance', '0.3333', '0.7500', '0.9500', '0', '1']);
    expect(logs).toContain('✗ exactMatch >= 0.8 exactMatch mean 0.5 < 0.8');
    expect(logs).toContain('✓ relevance >= 0.3 relevance is fine');
    expect(logs.at(-1)).toBe('Summary: 2 cases | 370ms | $0.0012 | 1 passed 1 failed');
  });

  it('shows how many cases each metric was scored on and how many errored', () => {
    report(
      makeResult({
        aggregated: { exactMatch: figures('exactMatch', 1, 2), relevance: figures('relevance', 1) },
        assertions: [],
        stats: { total: 3, errors: 1, duration: 370, cost: 0 },
      }),
      'console'
    );

    expect(cells(logs.find((line) => line.startsWith('Metric')) ?? '').at(-1)).toBe('Cases');
    expect(cells(logs.find((line) => line.startsWith('exactMatch')) ?? '').at(-1)).toBe('2');
    expect(cells(logs.find((line) => line.startsWith('relevance')) ?? '').at(-1)).toBe('-');
    expect(logs.at(-1)).toBe('Summary: 3 cases | 1 errored | 370ms | $0 | 0 passed');
  });
});

describe('csv reporter', () => {
  const linesOf = (result: EvalSuiteResult) => {
    report(result, 'csv', { path: join(dir, 'report') });
    return readFileSync(join(dir, 'report.csv'), 'utf-8').split('\n');
  };

  it('writes a row per case with a column per metric, an unscored one left empty', () => {
    expect(linesOf(makeResult())).toEqual([
      'input,expected,output,duration,exactMatch,relevance',
      'What is 2+2?,4,4,120,1,0.95',
      'Translate hello,,bonjour,250,,0',
      '',
    ]);
  });

  it.each([
    ['a comma', 'hello, world', '"hello, world"'],
    ['quotes', 'say "hi"', '"say ""hi"""'],
    ['a line break', 'a\nb', '"a\nb"'],
    ['a carriage return', 'a\rb', '"a\rb"'],
  ])('quotes a field with %s', (_, text, quoted) => {
    const one = { case: { input: text, expected: text }, output: text, duration: 1, scores: [] };

    expect(linesOf(makeResult({ results: [one] })).join('\n')).toBe(
      `input,expected,output,duration\n${quoted},${quoted},${quoted},1\n`
    );
  });

  it('adds a column for each flag a case carries', () => {
    const { results } = makeResult();
    const [header, first, second] = linesOf(
      makeResult({
        results: [
          { ...results[0], truncated: true },
          { ...results[1], paused: true, iterationLimitReached: true },
        ],
      })
    );

    expect(header).toBe(
      'input,expected,output,duration,truncated,iterationLimitReached,paused,exactMatch,relevance'
    );
    expect(first).toBe('What is 2+2?,4,4,120,true,,,1,0.95');
    expect(second).toBe('Translate hello,,bonjour,250,,true,true,,0');
  });

  it('quotes the name of a metric like any field', () => {
    const scores = [{ name: 'tone, polite', score: 1 }];
    const one = { case: { input: 'hi' }, output: 'hello', duration: 1, scores };

    expect(linesOf(makeResult({ results: [one] }))).toEqual([
      'input,expected,output,duration,"tone, polite"',
      'hi,,hello,1,1',
      '',
    ]);
  });

  it('says what went wrong on a case, only when something did', () => {
    const { results } = makeResult();
    const errored = { ...results[1], output: '', scores: [], error: 'timed out, twice' };
    const scores = [{ name: 'exactMatch', score: 0, error: 'boom' }];

    expect(
      linesOf(makeResult({ results: [results[0], errored, { ...results[0], scores }] }))
    ).toEqual([
      'input,expected,output,duration,error,exactMatch,relevance',
      'What is 2+2?,4,4,120,,1,0.95',
      'Translate hello,,,250,"error: timed out, twice",,',
      'What is 2+2?,4,4,120,metric exactMatch failed: boom,0,',
      '',
    ]);
  });
});

describe('ci reporter', () => {
  it('prints a line per assertion and fails the process without ending it', () => {
    report(makeResult({ stats: { total: 2, errors: 1, duration: 370, cost: 0 } }), 'ci');

    expect(logs).toEqual([
      'Eval: 2 cases | 1 errored | 370ms | $0',
      'FAIL exactMatch >= 0.8: exactMatch mean 0.5 < 0.8',
      'PASS relevance >= 0.3',
      'Result: 1 passed, 1 failed',
    ]);
    expect(process.exitCode).toBe(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it.each([
    ['every assertion passed', [{ name: 'check', passed: true, message: 'ok' }]],
    ['there is none', []],
  ])('leaves the exit code alone when %s', (_, assertions) => {
    report(makeResult({ assertions }), 'ci');

    expect(process.exitCode).toBeUndefined();
    expect(logs[0]).toBe('Eval: 2 cases | 370ms | $0.0012');
  });
});

describe('report()', () => {
  it('writes each file next to the base path, creating its folder, and runs ci last', () => {
    const base = join(dir, 'reports', 'eval');
    const result = makeResult();

    report(result, ['ci', 'json', 'csv', 'junit', 'console'], { path: `${base}.json` });

    expect(readFileSync(`${base}.json`, 'utf-8')).toBe(JSON.stringify(result, null, 2));
    expect(readFileSync(`${base}.csv`, 'utf-8')).toMatch(/^input,/);
    expect(readFileSync(`${base}.xml`, 'utf-8')).toMatch(/^<\?xml/);
    expect(logs.some((line) => line.startsWith('Summary'))).toBe(true);
    expect(logs.at(-1)).toBe('Result: 1 passed, 1 failed');
    expect(process.exitCode).toBe(1);
  });

  it('writes only the files asked for', () => {
    report(makeResult(), 'junit', { path: join(dir, 'out.JSON') });

    expect(existsSync(join(dir, 'out.xml'))).toBe(true);
    for (const type of ['json', 'csv'] satisfies ReporterType[]) {
      expect(existsSync(join(dir, `out.${type}`))).toBe(false);
    }
  });

  it('prints the github annotations', () => {
    vi.stubEnv('GITHUB_STEP_SUMMARY', undefined);
    try {
      report(makeResult(), 'github');
    } finally {
      vi.unstubAllEnvs();
    }

    expect(logs).toContain(
      '::error title=Eval assertion exactMatch >= 0.8::exactMatch mean 0.5 < 0.8'
    );
  });
});
