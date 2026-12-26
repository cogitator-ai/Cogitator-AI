import { setFlagsFromString } from 'node:v8';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ToolSandbox, deepEqual } from '../tool-generation';
import { generated } from './fixtures';

const returning = (expression: string) =>
  generated(`async function execute(params) { return ${expression}; }`);

const CONSTRUCTOR = '["constr" + "uctor"]';

describe('code the sandbox refuses to run', () => {
  const strict = new ToolSandbox({ maxExecutionTime: 3000 });

  const ATTACKS = [
    ['eval()', 'eval ("1")'],
    ['new Function()', 'new Function("return 1")()'],
    ['Function.prototype', 'Function.prototype'],
    ['dynamic import()', 'import ("node:fs")'],
    ['require()', 'require("node:fs")'],
    ['process access', 'process.env'],
    ['process access', 'process["env"]'],
    ['global access', 'global.process'],
    ['globalThis access', 'globalThis[params.key]'],
    ['window access', 'window.top'],
    ['document access', 'document.cookie'],
    ['child_process', '"node:child_process"'],
    ['spawn()', 'spawn("ls")'],
    ['execSync()', 'params.x.execSync("ls")'],
    ['execFile()', 'execFile("ls")'],
    ['__proto__', 'params.__proto__'],
    ['constructor access', 'params.constructor("x")'],
    ['constructor access', '(() => {}).constructor["name"]'],
    ['getPrototypeOf()', 'Object.getPrototypeOf(params)'],
    ['setPrototypeOf()', 'Object.setPrototypeOf(params, null)'],
    ['Reflect access', 'Reflect.ownKeys(params)'],
    ['Proxy access', 'new Proxy(params, {})'],
    ['Symbol.for()', 'Symbol.for("x")'],
    ['SharedArrayBuffer', 'new SharedArrayBuffer(8)'],
    ['Atomics', 'Atomics'],
    ['WeakRef', 'new WeakRef(params)'],
    ['FinalizationRegistry', 'new FinalizationRegistry(() => {})'],
    ['fetch()', 'fetch("https://example.com")'],
    ['XMLHttpRequest', 'new XMLHttpRequest()'],
    ['WebSocket', 'new WebSocket("ws://example.com")'],
    ['setTimeout()', 'new Promise((r) => setTimeout(r, 5))'],
    ['setInterval()', 'setInterval(() => {}, 5)'],
  ];

  it.each(ATTACKS)('%s in: %s', async (label, expression) => {
    const spread = expression.replace(/\s*([.[(])\s*/g, '\n  $1\n  ').replace('new ', 'new\n  ');
    const tight = expression.replace(/\s*([.[(])\s*/g, '$1');
    for (const code of [expression, spread, tight]) {
      expect(await strict.execute(returning(code), {})).toMatchObject({
        success: false,
        error: `Security violation: forbidden pattern detected - ${label}`,
      });
    }
  });

  it.each([
    ['a comment', 'import/**/("node:os")'],
    ['a line comment', 'import//\n("node:os")'],
    ['a phase', 'import.defer("node:os")'],
  ])('an import with %s before the bracket', async (_what, expression) => {
    expect((await strict.execute(returning(expression), {})).error).toBe(
      'Security violation: forbidden pattern detected - dynamic import()'
    );
  });

  it.each([
    ['eval()', '"ev" + "al(1)"'],
    ['require()', "'req' + 'uire(\"fs\")'"],
    ['child_process', '`child_` + `process`'],
    ['fetch()', '"fet"+"ch(1)"'],
  ])('%s put together from pieces', async (label, expression) => {
    expect(await strict.execute(returning(expression), {})).toMatchObject({
      success: false,
      error: `Security violation: obfuscated forbidden pattern detected - ${label}`,
    });
  });

  it('more than 200 lines', async () => {
    const lines = (count: number) => returning('1').implementation + '\n'.repeat(count - 1);
    expect(await strict.execute(generated(lines(200)), {})).toMatchObject({ success: true });
    expect((await strict.execute(generated(lines(201)), {})).error).toBe(
      'Implementation too large: 201 lines (max 200)'
    );
  });

  it('network and timers only when the isolation is strict, the rest always', async () => {
    const open = new ToolSandbox({ enabled: false, isolationLevel: 'permissive' });
    expect(await open.execute(returning('typeof setTimeout(() => {}, 0)'), {})).toMatchObject({
      success: true,
      result: 'object',
    });
    expect((await open.execute(returning('eval("1")'), {})).error).toContain('eval()');
  });
});

describe('code that gets past the text check', () => {
  const sandbox = new ToolSandbox({ maxExecutionTime: 3000 });

  it.each([
    ['a constructor of the sandbox', `Array${CONSTRUCTOR}("return 1")()`],
    ['the parameters', `params${CONSTRUCTOR}${CONSTRUCTOR}("return 1")()`],
    ['the console', `console.log${CONSTRUCTOR}("return 1")()`],
    ['a promise', `execute${CONSTRUCTOR}("return 1")()`],
    [
      'an error',
      `(() => { try { null.x } catch (e) { return e${CONSTRUCTOR}${CONSTRUCTOR}("return 1")() } })()`,
    ],
  ])('cannot build code from %s', async (_from, expression) => {
    const result = await sandbox.execute(returning(expression), { a: 1 });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/code generation from strings disallowed/i);
  });

  it('gets no code out of an error of the host', async () => {
    const unchecked = new ToolSandbox({ maxExecutionTime: 3000 });
    Object.assign(unchecked, { validateImplementation: () => undefined });
    const { result } = await unchecked.execute(
      generated(`async function execute() {
        const kind = (value) => typeof value${CONSTRUCTOR}${CONSTRUCTOR};
        try { await import('node:os'); } catch (error) { return [kind(error), kind(new Error())]; }
      }`),
      {}
    );
    expect(result).toEqual(['undefined', 'function']);
  });

  it('finds no host globals', async () => {
    const names = ['process', 'require', 'module', 'setTimeout', 'setImmediate', 'fetch', 'Buffer'];
    const types = `[${names.map((name) => `typeof ${name}`).join(', ')}]`;
    expect((await sandbox.execute(returning(types), {})).result).toEqual(
      names.map(() => 'undefined')
    );
  });

  it('leaves nothing behind for the next run', async () => {
    const counting = returning('(Array.runs = (Array.runs ?? 0) + 1)');
    expect((await sandbox.execute(counting, {})).result).toBe(1);
    expect((await sandbox.execute(counting, {})).result).toBe(1);
  });
});

describe('limits of the sandbox', () => {
  const short = new ToolSandbox({ maxExecutionTime: 150 });

  it.each([
    ['a loop', 'while (true) {}'],
    ['a loop of microtasks', 'while (true) await null;'],
  ])('ends %s at the time limit', async (_what, body) => {
    expect(
      await short.execute(generated(`async function execute() { ${body} }`), {})
    ).toMatchObject({
      success: false,
      error: 'Execution timeout: exceeded 150ms',
    });
  });

  it.each([
    ['without a limit for the process', 0],
    ['with a larger limit for the process', 4096],
  ])('ends a tool that fills the memory %s', async (_what, megabytes) => {
    setFlagsFromString(`--max-old-space-size=${megabytes}`);
    const small = new ToolSandbox({ maxExecutionTime: 10_000, maxMemory: 8 * 1024 * 1024 });
    const hungry = generated(
      'async function execute() { const all = []; while (true) all.push({ n: all.length }); }'
    );
    expect((await small.execute(hungry, {})).error).toMatch(
      /exceeded memory limit \(8388608 bytes\)/
    );
  });

  it.each([
    ['is done', 'return all.length;'],
    ['still runs', 'while (true) {}'],
  ])('counts typed arrays as memory of a tool that %s', async (_when, then) => {
    const small = new ToolSandbox({ maxExecutionTime: 10_000, maxMemory: 8 * 1024 * 1024 });
    const hungry = generated(`async function execute() {
      all = [];
      for (let i = 0; i < 4; i++) all.push(new Uint8Array(10 * 1024 * 1024).fill(1));
      ${then}
    }`);
    expect((await small.execute(hungry, {})).error).toMatch(/exceeded memory limit/);
  });

  it('reports a promise that can never settle without waiting for the time limit', async () => {
    const patient = new ToolSandbox({ maxExecutionTime: 60_000 });
    expect((await patient.execute(returning('new Promise(() => {})'), {})).error).toMatch(
      /never settled/
    );
  });
});

describe('results of the sandbox', () => {
  const sandbox = new ToolSandbox({ maxExecutionTime: 3000 });

  it.each([
    ['params.a + params.b', { a: 2, b: 3 }, 5],
    ['{ got: params }', undefined, { got: null }],
    ['undefined', {}, undefined],
    ['/(\\d+)/.exec(params.text)[1]', { text: 'order 42' }, '42'],
  ])('%s of %j is %j', async (expression, params, result) => {
    const run = await sandbox.execute(returning(expression), params);
    expect(run).toMatchObject({ success: true, logs: [] });
    expect(run.result).toEqual(result);
  });

  it.each([
    [
      'a thrown error',
      'async function execute() { throw new Error("no such city"); }',
      /^no such city$/,
    ],
    ['a thrown value', 'async function execute() { throw "bad"; }', /^bad$/],
    [
      'a circular result',
      'async function execute() { const a = {}; a.self = a; return a; }',
      /non-serializable/,
    ],
    ['no execute function', 'const run = 1;', /must define an execute function/],
    ['code that does not compile', 'async function execute( {', /^Tool code does not compile/],
  ])('says why it failed: %s', async (_what, code, message) => {
    const result = await sandbox.execute(generated(code), {});
    expect(result.success).toBe(false);
    expect(result.error).toMatch(message);
  });

  it('refuses parameters it cannot hand over', async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect((await sandbox.execute(returning('1'), circular)).error).toMatch(/JSON-serializable/);
  });

  it('keeps the first 1000 lines of the log, after a failure too', async () => {
    const talk = generated(`async function execute(params) {
      console.log("value", { a: params.a }, undefined);
      console.warn("careful");
      for (let i = 0; i < 1100; i++) console.info(i);
      throw new Error("done");
    }`);
    const { logs, error } = await sandbox.execute(talk, { a: 5 });
    expect(error).toBe('done');
    expect(logs?.slice(0, 3)).toEqual([
      '[LOG] value {"a":5} undefined',
      '[WARN] careful',
      '[INFO] 0',
    ]);
    expect(logs).toHaveLength(1000);
  });
});

describe('ToolSandbox.testWithCases', () => {
  it('tells a refused input from a timeout and a wrong result', async () => {
    const tool = generated(`async function execute(params) {
      if (params.mode === 'throw') throw new Error('invalid input');
      if (params.mode === 'hang') { while (true) {} }
      return { ok: [1] };
    }`);
    const ok = { input: { mode: 'ok' } };
    const refused = { input: { mode: 'throw' } };
    const hang = { input: { mode: 'hang' } };

    const report = await new ToolSandbox({ maxExecutionTime: 150 }).testWithCases(tool, [
      ok,
      { ...ok, expectedOutput: { ok: [1] } },
      { ...ok, allowThrow: true },
      { ...refused, shouldThrow: true },
      { ...refused, allowThrow: true },
      { ...ok, expectedOutput: { ok: [2] } },
      { ...ok, shouldThrow: true },
      refused,
      { ...refused, expectedOutput: 1 },
      { ...hang, shouldThrow: true },
      { ...hang, allowThrow: true },
    ]);

    expect(report.results.map(({ passed }) => passed)).toEqual([
      ...Array<boolean>(5).fill(true),
      ...Array<boolean>(6).fill(false),
    ]);
    expect(report).toMatchObject({ passed: 5, failed: 6 });
    expect(report.results[7]).toMatchObject({ input: { mode: 'throw' }, error: 'invalid input' });
  });

  it('does not take code that never ran for a tool that refused its input', async () => {
    const report = await new ToolSandbox().testWithCases(
      generated(String.raw`async function execute(params) {\n  return params.text;\n}`),
      [
        { input: {}, allowThrow: true },
        { input: {}, shouldThrow: true },
      ]
    );
    expect(report.failed).toBe(2);
  });
});

describe('ToolSandbox without isolation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const open = new ToolSandbox({ enabled: false, maxExecutionTime: 60_000 });

  it('still checks the code, runs it and leaves no timer behind', async () => {
    vi.useFakeTimers();
    expect(await open.execute(returning('params.a * 2'), { a: 21 })).toMatchObject({
      success: true,
      result: 42,
    });
    expect((await open.execute(returning('require("fs")'), {})).error).toContain(
      'Security violation'
    );
    expect((await open.execute(generated('const run = 1; const execute = 5;'), {})).error).toBe(
      'Implementation must define an execute function'
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up at the time limit and does not call that a refusal', async () => {
    vi.useFakeTimers();
    const never = generated('async function execute() { return new Promise(() => {}); }');
    const running = open.testWithCases(never, [{ input: {}, shouldThrow: true }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await running).results[0]).toMatchObject({
      passed: false,
      error: 'Execution timeout: exceeded 60000ms',
    });

    const throwing = generated('async function execute() { throw new Error("no"); }');
    expect((await open.testWithCases(throwing, [{ input: {}, shouldThrow: true }])).passed).toBe(1);
  });
});

describe('deepEqual', () => {
  const shared = { v: 1 };
  const loop = (n: number) => {
    const list: unknown[] = [n];
    const object: Record<string, unknown> = { n, list };
    list.push(object);
    object.self = object;
    return object;
  };

  it.each<[unknown, unknown, boolean]>([
    [NaN, NaN, true],
    [0, -0, false],
    [1, '1', false],
    [null, {}, false],
    [{}, null, false],
    [{ a: shared, b: shared }, { a: { v: 1 }, b: { v: 1 } }, true],
    [{ a: 1, b: undefined }, { a: 1 }, true],
    [{ a: 1 }, { a: 1, b: 2 }, false],
    [{ a: 1 }, { b: 1 }, false],
    [[1, 2], [1, 2], true],
    [[1, 2], [2, 1], false],
    [[1], [1, 2], false],
    [[1], { 0: 1 }, false],
    [[1, 2], [1, 3], false],
    [[], { length: 0 }, false],
    [new Date(5), new Date(5), true],
    [new Date(5), new Date(6), false],
    [new Date(5), {}, false],
    [/a/g, /a/g, true],
    [/a/g, /a/i, false],
    [/a/, /b/, false],
    [/a/, {}, false],
    [/a/, { source: 'a', flags: '' }, false],
    [new Map([['k', { a: 1 }]]), new Map([['k', { a: 1 }]]), true],
    [new Map([['k', 1]]), new Map([['k', 2]]), false],
    [new Map([['k', undefined]]), new Map([['j', undefined]]), false],
    [new Map([['k', 1]]), new Map(), false],
    [new Map(), {}, false],
    [new Map(), { size: 0 }, false],
    [new Set([{ a: 1 }, 2]), new Set([2, { a: 1 }]), true],
    [new Set([{ a: 1 }]), new Set([{ a: 2 }]), false],
    [new Set([1]), new Set([1, 2]), false],
    [new Set(), {}, false],
    [new Set(), { size: 0 }, false],
    [new Set([{ a: 1 }, { a: 1 }]), new Set([{ a: 1 }, { a: 2 }]), false],
    [{ a: 1 }, 5, false],
    [loop(1), loop(1), true],
    [loop(1), loop(2), false],
  ])('case %#: %o and %o', (a, b, equal) => {
    expect(deepEqual(a, b)).toBe(equal);
    expect(deepEqual(b, a)).toBe(equal);
  });
});
